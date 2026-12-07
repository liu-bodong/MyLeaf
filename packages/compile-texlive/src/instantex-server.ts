import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CompileAbortSignal } from '@myleaf/compile';
import { withoutFilePathEntries } from './run-process.js';

export interface InstantexServerOptions {
  /** The `instantex` binary. */
  readonly command: string;
  /** Arguments before `--serve FILE`, e.g. `--latex --synctex`. */
  readonly args: readonly string[];
  /** The root file, relative to `cwd`. */
  readonly file: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Maximum duration of one run; the process is restarted after it. */
  readonly timeoutMs: number;
}

/** How a run of `InstantexServer` ended. */
export type ServeOutcome =
  /** `code` is InstanTeX's exit code (0, or 1 after a fatal error). */
  | { readonly kind: 'done'; readonly code: number; readonly pageHashes: readonly string[] }
  /** The run stopped for `abort` before writing its outputs. */
  | { readonly kind: 'aborted' }
  | { readonly kind: 'timeout' }
  /** The process could not be started or stopped during the run. */
  | { readonly kind: 'failed'; readonly reason: string };

type ServeEvent =
  | { readonly event: 'preview'; readonly hashes: readonly string[] }
  | { readonly event: 'done'; readonly code: number; readonly hashes: readonly string[] }
  | { readonly event: 'aborted' }
  | { readonly event: 'error'; readonly message: string };

/**
 * A long-running `instantex --serve` process for one project (ADR 0018). It
 * keeps the document's state in memory between runs, so a run after an edit
 * resumes from just before the edit, and it reports a preview of the pages
 * with the edit before the run ends. Runs one at a time.
 */
export class InstantexServer {
  readonly #options: InstantexServerOptions;
  #child: ChildProcessWithoutNullStreams | null = null;
  /** Receives the events of the current run. */
  #listener:
    ((event: ServeEvent | { readonly event: 'exit'; readonly reason: string }) => void) | null =
    null;

  constructor(options: InstantexServerOptions) {
    this.#options = options;
  }

  get file(): string {
    return this.#options.file;
  }

  /**
   * Typesets the document once. `onPreview` gets the page hashes of the
   * preview PDF (`FILE.preview.pdf`) when one is written. When `signal` is
   * aborted, the run stops once its preview, if one is due, is out.
   */
  run(
    onPreview: (pageHashes: readonly string[]) => void,
    signal?: CompileAbortSignal,
  ): Promise<ServeOutcome> {
    if (this.#listener !== null) {
      return Promise.reject(new Error('InstanTeX is already running'));
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.#process();
    } catch (error) {
      return Promise.resolve({
        kind: 'failed',
        reason: `InstanTeX could not be started: ${String(error)}`,
      });
    }
    return new Promise<ServeOutcome>((resolve) => {
      const finish = (outcome: ServeOutcome) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.#listener = null;
        resolve(outcome);
      };
      const abort = () => child.stdin.write('abort\n');
      const timer = setTimeout(() => {
        this.close();
        finish({ kind: 'timeout' });
      }, this.#options.timeoutMs);
      this.#listener = (event) => {
        switch (event.event) {
          case 'preview':
            onPreview(event.hashes);
            break;
          case 'done':
            finish({ kind: 'done', code: event.code, pageHashes: event.hashes });
            break;
          case 'aborted':
            finish({ kind: 'aborted' });
            break;
          case 'error':
          case 'exit':
            finish({
              kind: 'failed',
              reason: event.event === 'exit' ? event.reason : event.message,
            });
            break;
        }
      };
      if (signal?.aborted === true) {
        finish({ kind: 'aborted' });
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      child.stdin.write('compile\n');
    });
  }

  /** Stops the process; the next run starts a new one. */
  close(): void {
    const child = this.#child;
    this.#child = null;
    child?.kill('SIGKILL');
  }

  #process(): ChildProcessWithoutNullStreams {
    if (this.#child !== null) return this.#child;
    const { command, args, file, cwd, env } = this.#options;
    const child = spawn(command, [...args, '--serve', file], {
      cwd,
      env: withoutFilePathEntries(env),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child = child;
    child.stderr.resume();
    // A failed start shows up as an `error` event, a crash as `exit`.
    const gone = (reason: string) => {
      if (this.#child === child) this.#child = null;
      this.#listener?.({ event: 'exit', reason });
    };
    child.on('error', (error) => gone(`InstanTeX could not be started: ${error.message}`));
    child.on('exit', () => gone('InstanTeX stopped unexpectedly'));
    child.stdin.on('error', () => undefined);
    createInterface({ input: child.stdout }).on('line', (line) => {
      let event: ServeEvent;
      try {
        event = JSON.parse(line) as ServeEvent;
      } catch {
        return;
      }
      this.#listener?.(event);
    });
    return child;
  }
}
