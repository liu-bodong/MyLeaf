import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseTexLog } from '@myleaf/compile';
import type {
  CompileBackend,
  CompileRequest,
  CompileResult,
  PdfOutput,
  PdfPoint,
  PdfRect,
  SourceLocation,
  TexEngine,
} from '@myleaf/compile';
import type { ProjectId } from '@myleaf/doc-model';
import type { AuxReferences } from '@myleaf/latex-syntax';
import { runProcess } from './run-process.js';
import type { ProcessResult } from './run-process.js';
import { synctexForward, synctexInverse } from './synctex.js';
import type { SynctexTarget } from './synctex.js';
import {
  SerialQueues,
  jobNameOf,
  projectDir,
  readAuxReferences,
  readOptional,
  syncDirectory,
  texEnv,
  toProjectPath,
} from './workspace.js';

export interface TexLiveCompileBackendOptions {
  /** Directory holding per-project build workspaces. */
  readonly workRoot: string;
  /** Maximum duration of one compile. Default: 60 s. */
  readonly timeoutMs?: number;
  readonly latexmkCommand?: string;
  readonly synctexCommand?: string;
}

const ENGINE_FLAGS: Record<TexEngine, string> = {
  pdflatex: '-pdf',
  xelatex: '-xelatex',
  lualatex: '-lualatex',
};

const STATE_FILE = 'state.json';

interface BuildState {
  /** TeX job name of the latest compile: the root file's name without extension. */
  readonly jobName: string;
}

/**
 * latexmk rules for what it does not make by itself (it runs makeindex for
 * `\makeindex`): glossaries and acronyms of the glossaries package, with
 * makeglossaries, and nomencl's nomenclature, whose style comes from the TeX
 * distribution (`openin_any=p` would keep makeindex from reading it).
 * InstanTeX's backend makes the same (`indexRuns`).
 */
const INDEX_RULES = [
  "add_cus_dep('glo', 'gls', 0, 'myleaf_glossaries');",
  "add_cus_dep('acn', 'acr', 0, 'myleaf_glossaries');",
  "add_cus_dep('nlo', 'nls', 0, 'myleaf_nomencl');",
  "sub myleaf_glossaries { my ($base, $path) = fileparse($_[0]); return system('makeglossaries', '-d', $path, $base); }",
  "sub myleaf_nomencl { local $ENV{openin_any} = 'r'; return system('makeindex', '-s', 'nomencl.ist', '-o', \"$_[0].nls\", \"$_[0].nlo\"); }",
].join(' ');

/**
 * CompileBackend running TeX Live's latexmk, with SyncTeX via the `synctex`
 * command-line tool: for documents InstanTeX cannot compile yet, and for
 * XeLaTeX and LuaLaTeX (ADR 0017). Workspace per project:
 *
 *   <workRoot>/<project-id>/src/   copy of the source; unchanged files keep
 *                                  their timestamps so latexmk can skip work
 *   <workRoot>/<project-id>/out/   aux files, log, PDF, SyncTeX data
 *
 * Hardening (not a sandbox; see ADR 0010): latexmk ignores rc files (they are
 * Perl code), shell escape is disabled, and TeX may only read and write files
 * inside the workspace and the TeX distribution.
 */
export class TexLiveCompileBackend implements CompileBackend {
  readonly #workRoot: string;
  readonly #timeoutMs: number;
  readonly #latexmk: string;
  readonly #synctex: string;
  readonly #queues = new SerialQueues<ProjectId>();

  constructor(options: TexLiveCompileBackendOptions) {
    this.#workRoot = resolve(options.workRoot);
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#latexmk = options.latexmkCommand ?? 'latexmk';
    this.#synctex = options.synctexCommand ?? 'synctex';
  }

  compile(request: CompileRequest): Promise<CompileResult> {
    return this.#queues.run(request.projectId, () => this.#compile(request));
  }

  async readPdf(projectId: ProjectId): Promise<PdfOutput | null> {
    const state = await this.#readState(projectId);
    if (state === null) {
      return null;
    }
    const data = await readOptional(join(this.#outDir(projectId), `${state.jobName}.pdf`));
    return data === null ? null : { data, pageHashes: null, preview: false };
  }

  async readReferences(projectId: ProjectId): Promise<AuxReferences | null> {
    const state = await this.#readState(projectId);
    return state === null ? null : readAuxReferences(this.#outDir(projectId), state.jobName);
  }

  async forwardSearch(projectId: ProjectId, location: SourceLocation): Promise<readonly PdfRect[]> {
    const target = await this.#synctexTarget(projectId);
    return target === null ? [] : synctexForward(target, location);
  }

  async inverseSearch(projectId: ProjectId, point: PdfPoint): Promise<SourceLocation | null> {
    const target = await this.#synctexTarget(projectId);
    return target === null ? null : synctexInverse(target, point);
  }

  discard(projectId: ProjectId): Promise<void> {
    return this.#queues.run(projectId, () =>
      rm(this.#projectDir(projectId), { recursive: true, force: true }),
    );
  }

  async #compile(request: CompileRequest): Promise<CompileResult> {
    const started = performance.now();
    const { projectId, rootFile } = request;
    const outDir = this.#outDir(projectId);
    await mkdir(outDir, { recursive: true });
    await syncDirectory(this.#srcDir(projectId), request.files);
    const jobName = jobNameOf(rootFile);
    const state: BuildState = { jobName };
    await writeFile(join(this.#projectDir(projectId), STATE_FILE), JSON.stringify(state));

    const run = await this.#runLatexmk(request);
    const log = new TextDecoder().decode(
      (await readOptional(join(outDir, `${jobName}.log`))) ?? new Uint8Array(),
    );
    const hasPdf = (await readOptional(join(outDir, `${jobName}.pdf`))) !== null;
    const srcDir = this.#srcDir(projectId);
    return {
      status: run.timedOut ? 'timeout' : run.exitCode === 0 ? 'success' : 'failure',
      hasPdf,
      durationMs: Math.round(performance.now() - started),
      log,
      diagnostics: parseTexLog(log, (raw) => toProjectPath(srcDir, raw)),
      compiler: 'latexmk',
      fallbackReason: null,
    };
  }

  #runLatexmk(request: CompileRequest): Promise<ProcessResult> {
    const outDir = this.#outDir(request.projectId);
    return runProcess(
      this.#latexmk,
      [
        '-norc',
        ENGINE_FLAGS[request.engine],
        '-synctex=1',
        '-interaction=nonstopmode',
        '-file-line-error',
        '-no-shell-escape',
        '-e',
        INDEX_RULES,
        `-outdir=${outDir}`,
        request.rootFile,
      ],
      { cwd: this.#srcDir(request.projectId), env: texEnv(outDir), timeoutMs: this.#timeoutMs },
    );
  }

  async #synctexTarget(projectId: ProjectId): Promise<SynctexTarget | null> {
    const state = await this.#readState(projectId);
    if (state === null) {
      return null;
    }
    const pdf = join(this.#outDir(projectId), `${state.jobName}.pdf`);
    if ((await readOptional(pdf)) === null) {
      return null;
    }
    return { command: this.#synctex, pdf, srcDir: this.#srcDir(projectId) };
  }

  async #readState(projectId: ProjectId): Promise<BuildState | null> {
    const raw = await readOptional(join(this.#projectDir(projectId), STATE_FILE));
    return raw === null ? null : (JSON.parse(new TextDecoder().decode(raw)) as BuildState);
  }

  #projectDir(projectId: ProjectId): string {
    return projectDir(this.#workRoot, projectId);
  }

  #srcDir(projectId: ProjectId): string {
    return join(this.#projectDir(projectId), 'src');
  }

  #outDir(projectId: ProjectId): string {
    return join(this.#projectDir(projectId), 'out');
  }
}
