import { mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ProjectId } from '@myleaf/doc-model';
import { parseAux } from '@myleaf/latex-syntax';
import type { AuxReferences, CitationReference, LabelReference } from '@myleaf/latex-syntax';
import { parseProjectPath } from '@myleaf/project';
import type { ProjectFile, ProjectPath } from '@myleaf/project';

const SAFE_ID = /^[\w-]+$/;

/** `<workRoot>/<project-id>`, refusing ids that are not safe directory names. */
export function projectDir(workRoot: string, projectId: ProjectId): string {
  if (!SAFE_ID.test(projectId)) {
    throw new Error(`Unsafe project id for a directory name: ${projectId}`);
  }
  return join(workRoot, projectId);
}

/** The TeX job name of a root file: its name without directory and extension. */
export function jobNameOf(rootFile: ProjectPath): string {
  return rootFile.slice(rootFile.lastIndexOf('/') + 1).replace(/\.[^.]*$/, '');
}

/**
 * Makes `dir` hold `files`, keeping files whose content is unchanged (and
 * their modification times). Removes files not in `files`: all of them, or,
 * with `previous`, only those listed there (the files of the last sync), so
 * that files the engine wrote next to the source stay. Returns whether
 * anything changed.
 */
export async function syncDirectory(
  dir: string,
  files: readonly ProjectFile[],
  previous?: readonly ProjectPath[],
): Promise<boolean> {
  let changed = false;
  await mkdir(dir, { recursive: true });
  const wanted = new Map(files.map((file) => [join(dir, ...file.path.split('/')), file.content]));

  const existing = await readdir(dir, { recursive: true, withFileTypes: true });
  const removable =
    previous === undefined
      ? existing.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
      : previous.map((path) => join(dir, ...path.split('/')));
  for (const path of removable) {
    if (!wanted.has(path)) {
      await rm(path, { force: true });
      changed = true;
    }
  }
  // Deepest first, so parents empty out before they are visited.
  const directories = existing
    .filter((e) => e.isDirectory())
    .map((e) => join(e.parentPath, e.name))
    .sort((a, b) => b.length - a.length);
  for (const directory of directories) {
    await rmdir(directory).catch((error: unknown) => {
      if (!isErrno(error, 'ENOTEMPTY', 'ENOENT')) throw error;
    });
  }

  for (const [path, content] of wanted) {
    const current = await readOptional(path);
    if (current === null || !Buffer.from(current).equals(content)) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
      changed = true;
    }
  }
  return changed;
}

export async function readOptional(path: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(path));
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  }
}

/** Label and citation numbers in `<dir>/<jobName>.aux` and the .aux files it reads (at most 200). */
export async function readAuxReferences(dir: string, jobName: string): Promise<AuxReferences> {
  const labels: Record<string, LabelReference> = {};
  const citations: Record<string, CitationReference> = {};
  const pending = [`${jobName}.aux`];
  const seen = new Set<string>();
  while (pending.length > 0 && seen.size < 200) {
    const path = resolve(dir, pending.shift()!);
    if (seen.has(path) || !path.startsWith(dir + sep)) continue;
    seen.add(path);
    const content = await readOptional(path);
    if (content === null) continue;
    const aux = parseAux(new TextDecoder().decode(content));
    Object.assign(labels, aux.labels);
    Object.assign(citations, aux.citations);
    pending.push(...aux.inputs);
  }
  return { labels, citations };
}

/** Maps a path printed by TeX or SyncTeX (relative to `srcDir`, or absolute) to a project path. */
export function toProjectPath(srcDir: string, raw: string): ProjectPath | null {
  if (raw === '') return null;
  const relativePath = relative(srcDir, resolve(srcDir, raw));
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    return null;
  }
  try {
    return parseProjectPath(relativePath.split(sep).join('/'));
  } catch {
    return null;
  }
}

/**
 * The environment TeX programs run in. Hardening (not a sandbox; ADR 0010):
 * no absolute paths outside `outDir`, no parent directories, no dot files,
 * for reading and writing.
 */
export function texEnv(outDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    openin_any: 'p',
    openout_any: 'p',
    TEXMFOUTPUT: outDir,
    // Unwrapped log lines, so diagnostics can be parsed.
    max_print_line: '10000',
  };
}

/** Runs tasks for the same key one after another. */
export class SerialQueues<K> {
  readonly #tails = new Map<K, Promise<unknown>>();

  run<T>(key: K, task: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => undefined);
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return next;
  }
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String(error.code));
}
