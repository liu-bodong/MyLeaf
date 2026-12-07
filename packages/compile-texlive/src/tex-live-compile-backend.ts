import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseTexLog } from '@myleaf/compile';
import type {
  CompileBackend,
  CompileRequest,
  CompileResult,
  PdfPoint,
  PdfRect,
  SourceLocation,
  TexEngine,
} from '@myleaf/compile';
import type { ProjectId } from '@myleaf/doc-model';
import type { AuxReferences } from '@myleaf/latex-syntax';
import { runProcess } from './run-process.js';
import type { ProcessResult } from './run-process.js';
import { parseSynctexRecords } from './synctex-output.js';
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

  async readPdf(projectId: ProjectId): Promise<Uint8Array | null> {
    const state = await this.#readState(projectId);
    if (state === null) {
      return null;
    }
    return readOptional(join(this.#outDir(projectId), `${state.jobName}.pdf`));
  }

  async readReferences(projectId: ProjectId): Promise<AuxReferences | null> {
    const state = await this.#readState(projectId);
    return state === null ? null : readAuxReferences(this.#outDir(projectId), state.jobName);
  }

  async forwardSearch(projectId: ProjectId, location: SourceLocation): Promise<readonly PdfRect[]> {
    const pdf = await this.#pdfPath(projectId);
    if (pdf === null) {
      return [];
    }
    const input = join(this.#srcDir(projectId), ...location.file.split('/'));
    const result = await this.#runSynctex(projectId, [
      'view',
      '-i',
      `${location.line}:${location.column ?? 0}:${input}`,
      '-o',
      pdf,
    ]);
    return parseSynctexRecords(result, 'Page').flatMap((record) => {
      const value = (key: string) => Number(record.get(key));
      const [page, h, v, width, height] = [
        value('Page'),
        value('h'),
        value('v'),
        value('W'),
        value('H'),
      ];
      if (![page, h, v, width, height].every(Number.isFinite)) {
        return [];
      }
      // `v` is the baseline; the box extends `H` above it.
      return [{ page, x: h, y: v - height, width, height }];
    });
  }

  async inverseSearch(projectId: ProjectId, point: PdfPoint): Promise<SourceLocation | null> {
    const pdf = await this.#pdfPath(projectId);
    if (pdf === null) {
      return null;
    }
    const result = await this.#runSynctex(projectId, [
      'edit',
      '-o',
      `${point.page}:${point.x}:${point.y}:${pdf}`,
    ]);
    const record = parseSynctexRecords(result, 'Output')[0];
    // SyncTeX records the directory TeX ran in with symlinks resolved
    // (e.g. /private/var/... for /var/... on macOS), or as is (Windows, with
    // 8.3 short names and junctions): compare both with links resolved.
    const srcDir = await realpath(this.#srcDir(projectId));
    const input = record?.get('Input') ?? '';
    const inputPath = input === '' ? '' : await realpath(resolve(srcDir, input)).catch(() => input);
    const file = toProjectPath(srcDir, inputPath);
    const line = Number(record?.get('Line'));
    const column = Number(record?.get('Column'));
    if (file === null || !Number.isInteger(line) || line < 1) {
      return null;
    }
    return { file, line, column: Number.isInteger(column) && column >= 1 ? column : null };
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
        `-outdir=${outDir}`,
        request.rootFile,
      ],
      { cwd: this.#srcDir(request.projectId), env: texEnv(outDir), timeoutMs: this.#timeoutMs },
    );
  }

  async #runSynctex(projectId: ProjectId, args: readonly string[]): Promise<string> {
    const result = await runProcess(this.#synctex, args, {
      cwd: this.#outDir(projectId),
      env: process.env,
      timeoutMs: 10_000,
    });
    return result.stdout;
  }

  async #pdfPath(projectId: ProjectId): Promise<string | null> {
    const state = await this.#readState(projectId);
    if (state === null) {
      return null;
    }
    const pdf = join(this.#outDir(projectId), `${state.jobName}.pdf`);
    return (await readOptional(pdf)) === null ? null : pdf;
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
