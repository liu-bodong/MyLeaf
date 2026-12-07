import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { parseTexLog } from '@myleaf/compile';
import type {
  CompileBackend,
  CompileRequest,
  CompileResult,
  Diagnostic,
  PdfPoint,
  PdfRect,
  SourceLocation,
} from '@myleaf/compile';
import type { ProjectId } from '@myleaf/doc-model';
import type { AuxReferences } from '@myleaf/latex-syntax';
import type { ProjectFile, ProjectPath } from '@myleaf/project';
import { runProcess } from './run-process.js';
import { synctexForward, synctexInverse } from './synctex.js';
import type { SynctexTarget } from './synctex.js';
import type { ProcessResult } from './run-process.js';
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

export interface InstantexCompileBackendOptions {
  /** Directory holding per-project build workspaces (may be shared with `fallback`). */
  readonly workRoot: string;
  /** The `instantex` binary. */
  readonly command: string;
  /**
   * Compiles what InstanTeX cannot: documents using features it does not
   * support yet, and engines other than pdfLaTeX.
   */
  readonly fallback: CompileBackend;
  /** InstanTeX's cache of formats and preamble snapshots. Default: `<workRoot>/.instantex`. */
  readonly cacheDir?: string;
  /** Maximum duration of one InstanTeX, BibTeX or Biber run. Default: 60 s. */
  readonly timeoutMs?: number;
  readonly bibtexCommand?: string;
  readonly biberCommand?: string;
  readonly synctexCommand?: string;
  readonly kpsewhichCommand?: string;
}

/** Most InstanTeX runs per compile: the first, one after the bibliography, and reruns. */
const MAX_RUNS = 5;
/** LaTeX's and packages' requests for another run (cross references, outlines, natbib). */
const RERUN = /Rerun to get|Please rerun LaTeX|\(rerunfilecheck\)\s+Rerun/;
/**
 * InstanTeX's error for a feature it does not have yet (e.g. interlaced
 * PNGs), or its warning that its PDF differs from pdfTeX's (a font it could
 * not embed). The first group is the reason.
 */
const UNSUPPORTED =
  /^(?:(?:! |.*:\d+: )(?:[^:\n]*: )?([^\n]*not supported yet)|InstanTeX warning: ([^\n]*?))\.?$/m;
const STATE_FILE = 'instantex.json';

interface BuildState {
  readonly rootFile: ProjectPath;
  readonly jobName: string;
  /** Who produced the latest output. */
  readonly compiler: 'instantex' | 'fallback';
  /** The project files copied into the workspace by the latest compile. */
  readonly files: readonly ProjectPath[];
  /** What the bibliography was last made from (`bibliographyInputs`), or null. */
  readonly bibliography: string | null;
}

type Attempt =
  | { readonly kind: 'done'; readonly result: CompileResult }
  | { readonly kind: 'fallback'; readonly reason: string };

/**
 * CompileBackend on InstanTeX (ADR 0017), a TeX engine that typesets pdfLaTeX
 * documents several times faster than pdfLaTeX, resuming from a snapshot of
 * the state after the preamble. It runs once per compile, plus BibTeX or
 * Biber when the citations or `.bib` files change, plus reruns LaTeX asks
 * for. Workspace per project:
 *
 *   <workRoot>/<project-id>/instantex/   copy of the source, with the
 *                                        engine's output beside it
 *
 * Documents it cannot compile go to `fallback` (TeX Live's latexmk), which
 * then serves the output until the next compile:
 * - an engine other than pdfLaTeX;
 * - InstanTeX reports a feature it does not support yet (e.g. interlaced PNGs);
 * - it stops without a PDF, or with errors none of which is in a project
 *   file (likely InstanTeX's fault rather than the document's);
 * - it crashes or cannot be started.
 * A document's own errors (in project files) are shown as InstanTeX reports
 * them.
 *
 * InstanTeX writes SyncTeX data (`--synctex`) for source and PDF navigation.
 *
 * Hardening (not a sandbox; ADR 0010): documents may read and write only
 * inside the workspace and the TeX distribution (`openin_any`/`openout_any`).
 * `\write18` runs as pdflatex runs it by default: only TeX Live's
 * `shell_escape_commands` (e.g. `repstopdf` for `.eps` figures), without a
 * shell.
 */
export class InstantexCompileBackend implements CompileBackend {
  readonly #workRoot: string;
  readonly #command: string;
  readonly #fallback: CompileBackend;
  readonly #cacheDir: string;
  readonly #timeoutMs: number;
  readonly #bibtex: string;
  readonly #biber: string;
  readonly #synctex: string;
  readonly #kpsewhich: string;
  readonly #queues = new SerialQueues<ProjectId>();
  #ready: Promise<void> = Promise.resolve();

  constructor(options: InstantexCompileBackendOptions) {
    this.#workRoot = resolve(options.workRoot);
    this.#command = options.command;
    this.#fallback = options.fallback;
    this.#cacheDir = resolve(options.cacheDir ?? join(this.#workRoot, '.instantex'));
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#bibtex = options.bibtexCommand ?? 'bibtex';
    this.#biber = options.biberCommand ?? 'biber';
    this.#synctex = options.synctexCommand ?? 'synctex';
    this.#kpsewhich = options.kpsewhichCommand ?? 'kpsewhich';
  }

  /**
   * Builds InstanTeX's LaTeX format, which takes several seconds, ahead of
   * the first compile; compiles wait for it. Never rejects: a failure shows
   * up again, with its log, in the first compile.
   */
  prepare(): Promise<void> {
    this.#ready = (async () => {
      const dir = join(this.#cacheDir, 'prepare');
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, 'prepare.tex'),
          '\\documentclass{article}\\begin{document}x\\end{document}\n',
        );
        await this.#run(this.#command, ['--latex', '--quiet', 'prepare.tex'], dir);
      } catch {
        // Reported by the first compile.
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    })();
    return this.#ready;
  }

  compile(request: CompileRequest): Promise<CompileResult> {
    return this.#queues.run(request.projectId, async () => {
      await this.#ready;
      const started = performance.now();
      const attempt: Attempt =
        request.engine === 'pdflatex'
          ? await this.#compile(request, started)
          : { kind: 'fallback', reason: '' };
      if (attempt.kind === 'done') return attempt.result;
      await this.#updateState(request.projectId, { compiler: 'fallback' });
      const result = await this.#fallback.compile(request);
      return {
        ...result,
        durationMs: Math.round(performance.now() - started),
        fallbackReason: attempt.reason === '' ? null : attempt.reason,
      };
    });
  }

  async readPdf(projectId: ProjectId): Promise<Uint8Array | null> {
    const state = await this.#readState(projectId);
    if (state?.compiler !== 'instantex') return this.#fallback.readPdf(projectId);
    return readOptional(join(this.#dir(projectId), `${state.jobName}.pdf`));
  }

  async readReferences(projectId: ProjectId): Promise<AuxReferences | null> {
    const state = await this.#readState(projectId);
    if (state?.compiler !== 'instantex') return this.#fallback.readReferences(projectId);
    return readAuxReferences(this.#dir(projectId), state.jobName);
  }

  async forwardSearch(projectId: ProjectId, location: SourceLocation): Promise<readonly PdfRect[]> {
    const target = await this.#synctexTarget(projectId);
    if (target === 'fallback') return this.#fallback.forwardSearch(projectId, location);
    return target === null ? [] : synctexForward(target, location);
  }

  async inverseSearch(projectId: ProjectId, point: PdfPoint): Promise<SourceLocation | null> {
    const target = await this.#synctexTarget(projectId);
    if (target === 'fallback') return this.#fallback.inverseSearch(projectId, point);
    return target === null ? null : synctexInverse(target, point);
  }

  discard(projectId: ProjectId): Promise<void> {
    return this.#queues.run(projectId, async () => {
      await rm(this.#dir(projectId), { recursive: true, force: true });
      await rm(this.#stateFile(projectId), { force: true });
      await this.#fallback.discard(projectId);
    });
  }

  /** InstanTeX's SyncTeX data of the latest compile, if it made the PDF. */
  async #synctexTarget(projectId: ProjectId): Promise<SynctexTarget | 'fallback' | null> {
    const state = await this.#readState(projectId);
    if (state === null) return null;
    if (state.compiler !== 'instantex') return 'fallback';
    const dir = this.#dir(projectId);
    const pdf = join(dir, `${state.jobName}.pdf`);
    if ((await readOptional(pdf)) === null) return null;
    return { command: this.#synctex, pdf, srcDir: dir };
  }

  async #compile(request: CompileRequest, started: number): Promise<Attempt> {
    const { projectId, rootFile } = request;
    const dir = this.#dir(projectId);
    const jobName = jobNameOf(rootFile);
    const previous = await this.#readState(projectId);
    await syncDirectory(dir, request.files, previous?.files ?? []);
    let bibliography = previous?.jobName === jobName ? previous.bibliography : null;
    const save = (compiler: BuildState['compiler']) =>
      this.#writeState(projectId, {
        rootFile,
        jobName,
        compiler,
        files: request.files.map((file) => file.path),
        bibliography,
      });
    await save(previous?.compiler ?? 'fallback');
    // InstanTeX writes no PDF when no page was shipped out: never show the last one.
    await rm(join(dir, `${jobName}.pdf`), { force: true });

    let run: ProcessResult;
    let log = '';
    for (let runs = 1; ; runs++) {
      try {
        run = await this.#run(
          this.#command,
          ['--latex', '--quiet', '--file-line-error', '--synctex', rootFile],
          dir,
        );
      } catch (error) {
        return { kind: 'fallback', reason: `InstanTeX could not be started: ${String(error)}` };
      }
      if (run.timedOut) break;
      if (run.exitCode !== 0 && run.exitCode !== 1) {
        return { kind: 'fallback', reason: 'InstanTeX stopped unexpectedly' };
      }
      log = await this.#readText(join(dir, `${jobName}.log`));
      if (runs === MAX_RUNS || UNSUPPORTED.test(log)) break;
      const inputs = await this.#bibliographyInputs(dir, jobName, request.files);
      if (inputs !== null && inputs.key !== bibliography) {
        bibliography = inputs.key;
        await save('instantex');
        const before = await readOptional(join(dir, `${jobName}.bbl`));
        await this.#run(inputs.tool === 'biber' ? this.#biber : this.#bibtex, [jobName], dir).catch(
          () => undefined,
        );
        const after = await readOptional(join(dir, `${jobName}.bbl`));
        if (after !== null && (before === null || !Buffer.from(before).equals(after))) continue;
      }
      if (!RERUN.test(log)) break;
    }

    const unsupported = UNSUPPORTED.exec(log);
    if (unsupported !== null) {
      // e.g. `./paper.tex:12: pdfTeX error (ext1): interlaced PNG images are not supported yet.`
      return { kind: 'fallback', reason: `InstanTeX: ${unsupported[1] ?? unsupported[2]}` };
    }
    const diagnostics = parseTexLog(log, (raw) => toProjectPath(dir, raw));
    const errors = diagnostics.filter((d) => d.severity === 'error');
    const hasPdf = (await readOptional(join(dir, `${jobName}.pdf`))) !== null;
    // Errors only outside the project (in packages), or no PDF without any
    // error, are more likely InstanTeX's shortcomings than the document's.
    const engineFault = errors.length > 0 ? !errors.some(inProject) : !hasPdf;
    if (!run.timedOut && engineFault) {
      const first = errors[0]?.message;
      return {
        kind: 'fallback',
        reason: first === undefined ? 'InstanTeX wrote no PDF' : `InstanTeX: ${first}`,
      };
    }
    await save('instantex');
    return {
      kind: 'done',
      result: {
        status: run.timedOut ? 'timeout' : errors.length > 0 ? 'failure' : 'success',
        hasPdf,
        durationMs: Math.round(performance.now() - started),
        log,
        diagnostics,
        compiler: 'instantex',
        fallbackReason: null,
      },
    };
  }

  /**
   * Which program makes the bibliography and a key of what it reads (see
   * `bibliographyInputs`), or null when there is nothing for it to do. As
   * latexmk does, BibTeX does not run when a `.bib` file it would read is
   * missing but a `.bbl` is there: arXiv sources, for one, come with the
   * `.bbl` and without the `.bib`, and BibTeX would empty the `.bbl`.
   */
  async #bibliographyInputs(
    dir: string,
    jobName: string,
    files: readonly ProjectFile[],
  ): Promise<{ tool: 'bibtex' | 'biber'; key: string } | null> {
    const inputs = await bibliographyInputs(dir, jobName, files);
    if (inputs?.tool !== 'bibtex' || inputs.databases.length === 0) return inputs;
    if ((await readOptional(join(dir, `${jobName}.bbl`))) === null) return inputs;
    for (const database of inputs.databases) {
      const name = database.endsWith('.bib') ? database : `${database}.bib`;
      const path = resolve(dir, name);
      if (path.startsWith(dir + sep) && (await readOptional(path)) !== null) continue;
      const found = await this.#run(this.#kpsewhich, [name], dir).catch(() => null);
      if (found?.exitCode !== 0) return null;
    }
    return inputs;
  }

  #run(command: string, args: readonly string[], dir: string): Promise<ProcessResult> {
    return runProcess(command, args, {
      cwd: dir,
      env: { ...texEnv(dir), INSTANTEX_CACHE: this.#cacheDir },
      timeoutMs: this.#timeoutMs,
    });
  }

  async #readText(path: string): Promise<string> {
    const content = await readOptional(path);
    return content === null ? '' : new TextDecoder().decode(content);
  }

  async #readState(projectId: ProjectId): Promise<BuildState | null> {
    const raw = await readOptional(this.#stateFile(projectId));
    return raw === null ? null : (JSON.parse(new TextDecoder().decode(raw)) as BuildState);
  }

  async #writeState(projectId: ProjectId, state: BuildState): Promise<void> {
    await mkdir(this.#projectDir(projectId), { recursive: true });
    await writeFile(this.#stateFile(projectId), JSON.stringify(state));
  }

  async #updateState(projectId: ProjectId, change: Partial<BuildState>): Promise<void> {
    const state = await this.#readState(projectId);
    if (state !== null) await this.#writeState(projectId, { ...state, ...change });
  }

  #projectDir(projectId: ProjectId): string {
    return projectDir(this.#workRoot, projectId);
  }

  #dir(projectId: ProjectId): string {
    return join(this.#projectDir(projectId), 'instantex');
  }

  #stateFile(projectId: ProjectId): string {
    return join(this.#projectDir(projectId), STATE_FILE);
  }
}

function inProject(diagnostic: Diagnostic): boolean {
  return diagnostic.file !== null;
}

/**
 * Which program makes the bibliography and a key of what it reads: for
 * BibTeX, the citation lines of the `.aux` files; for Biber (biblatex), the
 * `.bcf` file; and the project's `.bib` files. Null without a bibliography.
 * `databases`: the `.bib` files BibTeX reads, as `\bibdata` names them.
 */
async function bibliographyInputs(
  dir: string,
  jobName: string,
  files: readonly ProjectFile[],
): Promise<{ tool: 'bibtex' | 'biber'; key: string; databases: readonly string[] } | null> {
  const hash = createHash('sha256');
  const bcf = await readOptional(join(dir, `${jobName}.bcf`));
  let tool: 'bibtex' | 'biber';
  const databases: string[] = [];
  if (bcf !== null) {
    tool = 'biber';
    hash.update(bcf);
  } else {
    const aux = await readOptional(join(dir, `${jobName}.aux`));
    const text = aux === null ? '' : new TextDecoder().decode(aux);
    if (!text.includes('\\bibdata{')) return null;
    tool = 'bibtex';
    // BibTeX also reads the .aux files of \include'd chapters.
    const lines = [text];
    for (const [, name] of text.matchAll(/^\\@input\{([^}]+)\}/gm)) {
      const path = resolve(dir, name ?? '');
      const included = path.startsWith(dir + sep) ? await readOptional(path) : null;
      if (included !== null) lines.push(new TextDecoder().decode(included));
    }
    for (const line of lines.join('\n').split('\n')) {
      if (/^\\(?:citation|bibdata|bibstyle)\{/.test(line)) hash.update(`${line}\n`);
      const bibdata = /^\\bibdata\{([^}]*)\}/.exec(line);
      if (bibdata !== null) databases.push(...bibdata[1]!.split(',').map((name) => name.trim()));
    }
  }
  for (const file of files) {
    if (file.path.endsWith('.bib') || file.path.endsWith('.bst')) {
      hash.update(`${file.path}\n`).update(file.content);
    }
  }
  return { tool, key: `${tool}:${hash.digest('hex')}`, databases };
}
