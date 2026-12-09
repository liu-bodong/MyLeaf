import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { CompileSupersededError, parseTexLog } from '@myleaf/compile';
import type {
  CompileBackend,
  CompileOptions,
  CompileRequest,
  CompileResult,
  Diagnostic,
  PdfOutput,
  PdfPoint,
  PdfRect,
  SourceLocation,
} from '@myleaf/compile';
import type { ProjectId } from '@myleaf/doc-model';
import type { AuxReferences } from '@myleaf/latex-syntax';
import type { ProjectFile, ProjectPath } from '@myleaf/project';
import { InstantexServer } from './instantex-server.js';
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
  /** Maximum duration of one InstanTeX, BibTeX, Biber or makeindex run. Default: 60 s. */
  readonly timeoutMs?: number;
  readonly bibtexCommand?: string;
  readonly biberCommand?: string;
  readonly makeindexCommand?: string;
  readonly synctexCommand?: string;
  readonly kpsewhichCommand?: string;
}

/** A project's InstanTeX process stops after this long without a compile (it holds ~350 MB). */
const IDLE_MS = 10 * 60_000;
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
  /** What the index, glossaries and nomenclature were last made from (`indexRuns`), or null. */
  readonly indexes?: string | null;
}

type Attempt =
  | { readonly kind: 'done'; readonly result: CompileResult }
  | { readonly kind: 'fallback'; readonly reason: string };

/**
 * CompileBackend on InstanTeX (ADRs 0017, 0018), a TeX engine that typesets
 * pdfLaTeX documents several times faster than pdfLaTeX. Each project has a
 * long-running `instantex --serve` process that keeps copies of the
 * document's state taken during each run, so a run after an edit resumes
 * from just before the edit and reports a preview of the edited pages before
 * it ends (`CompileOptions.onPreview`). It runs once per compile, plus BibTeX
 * or Biber when the citations or `.bib` files change, makeindex when the
 * index, glossary or nomenclature entries change, plus reruns LaTeX asks
 * for. A compile whose `signal` is aborted stops after its preview. The
 * process stops after 10 minutes without a compile. Workspace per project:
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
  readonly #makeindex: string;
  readonly #synctex: string;
  readonly #kpsewhich: string;
  readonly #queues = new SerialQueues<ProjectId>();
  /** Each project's InstanTeX process, and the timer that stops it when idle. */
  readonly #servers = new Map<ProjectId, { server: InstantexServer; idle?: NodeJS.Timeout }>();
  /** The latest PDF InstanTeX wrote for a project (final or preview), with its page hashes. */
  readonly #latest = new Map<ProjectId, PdfOutput>();
  #ready: Promise<void> = Promise.resolve();

  constructor(options: InstantexCompileBackendOptions) {
    this.#workRoot = resolve(options.workRoot);
    this.#command = options.command;
    this.#fallback = options.fallback;
    this.#cacheDir = resolve(options.cacheDir ?? join(this.#workRoot, '.instantex'));
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#bibtex = options.bibtexCommand ?? 'bibtex';
    this.#biber = options.biberCommand ?? 'biber';
    this.#makeindex = options.makeindexCommand ?? 'makeindex';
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

  compile(request: CompileRequest, options: CompileOptions = {}): Promise<CompileResult> {
    return this.#queues.run(request.projectId, async () => {
      if (options.signal?.aborted === true) throw new CompileSupersededError();
      await this.#ready;
      const started = performance.now();
      const attempt: Attempt =
        request.engine === 'pdflatex'
          ? await this.#compile(request, started, options)
          : { kind: 'fallback', reason: '' };
      if (attempt.kind === 'done') return attempt.result;
      this.#latest.delete(request.projectId);
      await this.#updateState(request.projectId, { compiler: 'fallback' });
      const result = await this.#fallback.compile(request);
      return {
        ...result,
        durationMs: Math.round(performance.now() - started),
        fallbackReason: attempt.reason === '' ? null : attempt.reason,
      };
    });
  }

  async readPdf(projectId: ProjectId): Promise<PdfOutput | null> {
    const latest = this.#latest.get(projectId);
    if (latest !== undefined) return latest;
    const state = await this.#readState(projectId);
    if (state?.compiler !== 'instantex') return this.#fallback.readPdf(projectId);
    const data = await readOptional(join(this.#dir(projectId), `${state.jobName}.pdf`));
    return data === null ? null : { data, pageHashes: null, preview: false };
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
      this.#stopServer(projectId);
      this.#latest.delete(projectId);
      await rm(this.#dir(projectId), { recursive: true, force: true });
      await rm(this.#stateFile(projectId), { force: true });
      await this.#fallback.discard(projectId);
    });
  }

  /** Stops every project's InstanTeX process (when the server shuts down). */
  close(): void {
    for (const projectId of [...this.#servers.keys()]) this.#stopServer(projectId);
  }

  /** The project's InstanTeX process for `rootFile`, started on its first run. */
  #server(projectId: ProjectId, rootFile: ProjectPath, dir: string): InstantexServer {
    const entry = this.#servers.get(projectId);
    if (entry !== undefined) clearTimeout(entry.idle);
    if (entry?.server.file === rootFile) return entry.server;
    if (entry !== undefined) this.#stopServer(projectId);
    const server = new InstantexServer({
      command: this.#command,
      args: ['--latex', '--quiet', '--file-line-error', '--synctex'],
      file: rootFile,
      cwd: dir,
      env: { ...texEnv(dir), INSTANTEX_CACHE: this.#cacheDir },
      timeoutMs: this.#timeoutMs,
    });
    this.#servers.set(projectId, { server });
    return server;
  }

  #idle(projectId: ProjectId): void {
    const entry = this.#servers.get(projectId);
    if (entry === undefined) return;
    clearTimeout(entry.idle);
    entry.idle = setTimeout(() => this.#stopServer(projectId), IDLE_MS);
    entry.idle.unref();
  }

  #stopServer(projectId: ProjectId): void {
    const entry = this.#servers.get(projectId);
    if (entry === undefined) return;
    clearTimeout(entry.idle);
    entry.server.close();
    this.#servers.delete(projectId);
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

  async #compile(
    request: CompileRequest,
    started: number,
    options: CompileOptions,
  ): Promise<Attempt> {
    try {
      return await this.#compileRuns(request, started, options);
    } finally {
      this.#idle(request.projectId);
    }
  }

  async #compileRuns(
    request: CompileRequest,
    started: number,
    options: CompileOptions,
  ): Promise<Attempt> {
    const { projectId, rootFile } = request;
    const dir = this.#dir(projectId);
    const jobName = jobNameOf(rootFile);
    const previous = await this.#readState(projectId);
    await syncDirectory(dir, request.files, previous?.files ?? []);
    let bibliography = previous?.jobName === jobName ? previous.bibliography : null;
    let indexes = previous?.jobName === jobName ? (previous.indexes ?? null) : null;
    const save = (compiler: BuildState['compiler']) =>
      this.#writeState(projectId, {
        rootFile,
        jobName,
        compiler,
        files: request.files.map((file) => file.path),
        bibliography,
        indexes,
      });
    await save(previous?.compiler ?? 'fallback');
    // InstanTeX writes no PDF when no page was shipped out: never show the last one.
    await rm(join(dir, `${jobName}.pdf`), { force: true });

    const server = this.#server(projectId, rootFile, dir);
    const preview = (pageHashes: readonly string[]) => {
      let data: Uint8Array;
      try {
        // At once: the next run may write a new preview.
        data = new Uint8Array(readFileSync(join(dir, `${jobName}.preview.pdf`)));
      } catch {
        return;
      }
      this.#latest.set(projectId, { data, pageHashes, preview: true });
      options.onPreview?.();
    };
    let timedOut = false;
    let pageHashes: readonly string[] = [];
    let log = '';
    for (let runs = 1; ; runs++) {
      if (options.signal?.aborted === true) throw new CompileSupersededError();
      const outcome = await server.run(preview, options.signal);
      if (outcome.kind === 'aborted') throw new CompileSupersededError();
      if (outcome.kind === 'failed') return { kind: 'fallback', reason: outcome.reason };
      if (outcome.kind === 'timeout') {
        timedOut = true;
        break;
      }
      pageHashes = outcome.pageHashes;
      log = await this.#readText(join(dir, `${jobName}.log`));
      if (runs === MAX_RUNS || UNSUPPORTED.test(log)) break;
      let changed = false;
      const inputs = await this.#bibliographyInputs(dir, jobName, request.files);
      if (inputs !== null && inputs.key !== bibliography) {
        bibliography = inputs.key;
        await save('instantex');
        changed ||= await outputChanged(dir, [`${jobName}.bbl`], () =>
          this.#run(inputs.tool === 'biber' ? this.#biber : this.#bibtex, [jobName], dir),
        );
      }
      const index = await indexRuns(dir, jobName);
      if (index !== null && index.key !== indexes) {
        indexes = index.key;
        await save('instantex');
        changed ||= await outputChanged(
          dir,
          index.runs.map((run) => run.output),
          async () => {
            // Index styles come from the TeX distribution (nomencl.ist), which
            // `openin_any=p` keeps makeindex from reading; `r` still refuses dot files.
            for (const run of index.runs) {
              await this.#run(this.#makeindex, run.args, dir, { openin_any: 'r' });
            }
          },
        );
      }
      if (changed) continue;
      if (!RERUN.test(log)) break;
    }

    const unsupported = UNSUPPORTED.exec(log);
    if (unsupported !== null) {
      // e.g. `./paper.tex:12: pdfTeX error (ext1): interlaced PNG images are not supported yet.`
      return { kind: 'fallback', reason: `InstanTeX: ${unsupported[1] ?? unsupported[2]}` };
    }
    const diagnostics = parseTexLog(log, (raw) => toProjectPath(dir, raw));
    const errors = diagnostics.filter((d) => d.severity === 'error');
    const pdf = await readOptional(join(dir, `${jobName}.pdf`));
    const hasPdf = pdf !== null;
    // Errors only outside the project (in packages), or no PDF without any
    // error, are more likely InstanTeX's shortcomings than the document's.
    const engineFault = errors.length > 0 ? !errors.some(inProject) : !hasPdf;
    if (!timedOut && engineFault) {
      const first = errors[0]?.message;
      return {
        kind: 'fallback',
        reason: first === undefined ? 'InstanTeX wrote no PDF' : `InstanTeX: ${first}`,
      };
    }
    await save('instantex');
    if (pdf === null) this.#latest.delete(projectId);
    else this.#latest.set(projectId, { data: pdf, pageHashes, preview: false });
    return {
      kind: 'done',
      result: {
        status: timedOut ? 'timeout' : errors.length > 0 ? 'failure' : 'success',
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

  #run(
    command: string,
    args: readonly string[],
    dir: string,
    env: NodeJS.ProcessEnv = {},
  ): Promise<ProcessResult> {
    return runProcess(command, args, {
      cwd: dir,
      env: { ...texEnv(dir), INSTANTEX_CACHE: this.#cacheDir, ...env },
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

/**
 * Runs `work` (a tool that writes the files `outputs`, such as BibTeX) and
 * tells whether any of them changed, so LaTeX must run again. A failed tool
 * leaves its log for the document's next run to report.
 */
async function outputChanged(
  dir: string,
  outputs: readonly string[],
  work: () => Promise<unknown>,
): Promise<boolean> {
  const read = () => Promise.all(outputs.map((name) => readOptional(join(dir, name))));
  const before = await read();
  await work().catch(() => undefined);
  const after = await read();
  return after.some((data, i) => {
    const old = before[i];
    return data !== null && (old === null || old === undefined || !Buffer.from(old).equals(data));
  });
}

/** A name makeindex may be given: no directories, as the document wrote it in the `.aux` file. */
const PLAIN_NAME = /^[\w.-]+$/;

/**
 * The makeindex runs a document needs, as latexmk and makeglossaries run
 * them, and a key of what they read; null when there are none:
 * - its index (`\makeindex`): `job.idx` into `job.ind`;
 * - each glossary of the glossaries package that uses makeindex (the
 *   `.aux` file names them with `\@newglossary` and the style with
 *   `\@istfilename`); glossaries sorted by xindy are not made;
 * - its nomenclature (nomencl): `job.nlo` into `job.nls`.
 */
async function indexRuns(
  dir: string,
  jobName: string,
): Promise<{ key: string; runs: { args: string[]; output: string }[] } | null> {
  const runs: { args: string[]; input: string; output: string }[] = [];
  const has = async (name: string) => (await readOptional(join(dir, name))) !== null;
  const idx = `${jobName}.idx`;
  if (await has(idx))
    runs.push({ args: ['-o', `${jobName}.ind`, idx], input: idx, output: `${jobName}.ind` });
  const aux = await readOptional(join(dir, `${jobName}.aux`));
  const text = aux === null ? '' : new TextDecoder().decode(aux);
  const ist = /^\\@istfilename\{([^}]*)\}/m.exec(text)?.[1];
  if (ist !== undefined && ist.endsWith('.ist') && PLAIN_NAME.test(ist)) {
    const order = /^\\@glsorder\{letter\}/m.test(text) ? ['-l'] : [];
    for (const [, log, out, input] of text.matchAll(
      /^\\@newglossary\{[^}]*\}\{([^}]*)\}\{([^}]*)\}\{([^}]*)\}/gm,
    )) {
      const [logName, outName, inName] = [log, out, input].map((ext) => `${jobName}.${ext ?? ''}`);
      if (![logName, outName, inName].every((name) => PLAIN_NAME.test(name!))) continue;
      if (!(await has(inName!))) continue;
      runs.push({
        args: [...order, '-s', ist, '-t', logName!, '-o', outName!, inName!],
        input: inName!,
        output: outName!,
      });
    }
  }
  const nlo = `${jobName}.nlo`;
  if (await has(nlo)) {
    runs.push({
      args: ['-s', 'nomencl.ist', '-o', `${jobName}.nls`, nlo],
      input: nlo,
      output: `${jobName}.nls`,
    });
  }
  if (runs.length === 0) return null;
  const hash = createHash('sha256');
  for (const run of runs) {
    hash.update(`${run.args.join(' ')}\n`);
    hash.update((await readOptional(join(dir, run.input))) ?? new Uint8Array());
  }
  if (ist !== undefined && PLAIN_NAME.test(ist))
    hash.update((await readOptional(join(dir, ist))) ?? new Uint8Array());
  return { key: `makeindex:${hash.digest('hex')}`, runs };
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
