import type { ProjectId } from '@myleaf/doc-model';
import type { AuxReferences } from '@myleaf/latex-syntax';
import type { ProjectFile, ProjectPath } from '@myleaf/project';
import type { Diagnostic } from './diagnostics.js';

export type TexEngine = 'pdflatex' | 'xelatex' | 'lualatex';

/**
 * The program that produced a compile's result: InstanTeX, or TeX Live's
 * latexmk (for documents InstanTeX cannot compile yet, and for XeLaTeX and
 * LuaLaTeX).
 */
export type Compiler = 'instantex' | 'latexmk';

export interface CompileRequest {
  readonly projectId: ProjectId;
  readonly rootFile: ProjectPath;
  readonly engine: TexEngine;
  /**
   * The complete source tree to compile. Passed explicitly (rather than read
   * from storage) so callers can compile a projection, e.g. with suggestions
   * applied (ADR 0005).
   */
  readonly files: readonly ProjectFile[];
}

/** `failure`: the engine reported errors (a PDF may still exist). `timeout`: the run was killed. */
export type CompileStatus = 'success' | 'failure' | 'timeout';

export interface CompileResult {
  readonly status: CompileStatus;
  readonly hasPdf: boolean;
  readonly durationMs: number;
  /** The engine's log file for the root document (empty if none was written). */
  readonly log: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly compiler: Compiler;
  /**
   * Why InstanTeX's result was not used and latexmk compiled the document
   * instead, as a phrase starting with "InstanTeX" (e.g. "InstanTeX:
   * interlaced PNG images are not supported yet"); null otherwise.
   */
  readonly fallbackReason: string | null;
}

/** A compile's PDF, as `readPdf` returns it. */
export interface PdfOutput {
  readonly data: Uint8Array;
  /**
   * One hash per page of how the page looks (InstanTeX's), so a viewer can
   * redraw only the pages that changed; null when the compiler gives none.
   */
  readonly pageHashes: readonly string[] | null;
  /**
   * The first pages of a compile still running, up to and including the
   * pages with the latest edit: the pages after them are still those of the
   * previous PDF.
   */
  readonly preview: boolean;
}

export interface CompileOptions {
  /**
   * Called when a preview of the compile's PDF can be read with `readPdf`,
   * before the compile ends.
   */
  readonly onPreview?: () => void;
  /**
   * Aborted when a newer compile replaces this one: the compile ends early
   * (after its preview, if one is due) with `CompileSupersededError`.
   */
  readonly signal?: CompileAbortSignal;
}

/** The part of an `AbortSignal` a compile uses (this package has no DOM or Node types). */
export interface CompileAbortSignal {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** A compile stopped because a newer one replaced it (`CompileOptions.signal`). */
export class CompileSupersededError extends Error {
  constructor() {
    super('A newer compile replaced this one');
    this.name = 'CompileSupersededError';
  }
}

/** A position in a source file. `line` is 1-based; `column` is 1-based or null if unknown. */
export interface SourceLocation {
  readonly file: ProjectPath;
  readonly line: number;
  readonly column: number | null;
}

/** A point on a PDF page, in PDF points (1/72 in) from the page's top-left corner. */
export interface PdfPoint {
  readonly page: number;
  readonly x: number;
  readonly y: number;
}

/** A box on a PDF page; `x`/`y` is its top-left corner. Units as in PdfPoint. */
export interface PdfRect extends PdfPoint {
  readonly width: number;
  readonly height: number;
}

/**
 * Port: turns a project's source into a PDF and maps between source and PDF
 * positions (SyncTeX). Implementations keep per-project build state so
 * repeated compiles can be incremental. Compiles of one project are
 * serialized; compiles of different projects may run concurrently.
 */
export interface CompileBackend {
  compile(request: CompileRequest, options?: CompileOptions): Promise<CompileResult>;

  /** The PDF of the latest compile (or its preview), or `null` if none exists. */
  readPdf(projectId: ProjectId): Promise<PdfOutput | null>;

  /**
   * Label and citation numbers the latest compile recorded (its `.aux` files),
   * for showing them outside the PDF (visual mode); null before the first compile.
   */
  readReferences(projectId: ProjectId): Promise<AuxReferences | null>;

  /** PDF boxes produced by a source location (empty if none). */
  forwardSearch(projectId: ProjectId, location: SourceLocation): Promise<readonly PdfRect[]>;

  /** Source location that produced a PDF point, or `null` if none. */
  inverseSearch(projectId: ProjectId, point: PdfPoint): Promise<SourceLocation | null>;

  /** Removes all build state of a project. */
  discard(projectId: ProjectId): Promise<void>;
}
