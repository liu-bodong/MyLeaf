import { CompileSupersededError } from '@myleaf/compile';
import type {
  CompileBackend,
  CompileOptions,
  CompileRequest,
  CompileResult,
  PdfOutput,
  PdfPoint,
  PdfRect,
  SourceLocation,
} from '@myleaf/compile';
import type { ProjectId } from '@myleaf/doc-model';
import type { AuxReferences } from '@myleaf/latex-syntax';

/**
 * CompileBackend test double: records requests, "compiles" instantly and
 * answers searches with fixed values. Not a real TeX engine.
 */
export class FakeCompileBackend implements CompileBackend {
  readonly requests: CompileRequest[] = [];
  readonly discarded: ProjectId[] = [];
  pdf: PdfOutput | null = null;
  /** Returned by `readReferences`. */
  references: AuxReferences | null = null;
  readonly rect: PdfRect = { page: 1, x: 10, y: 20, width: 30, height: 5 };
  /**
   * When set, a compile reports a preview, then waits for this; one whose
   * signal was aborted meanwhile ends superseded.
   */
  hold: Promise<void> | null = null;

  async compile(request: CompileRequest, options: CompileOptions = {}): Promise<CompileResult> {
    this.requests.push(request);
    if (this.hold !== null) {
      options.onPreview?.();
      await this.hold;
      if (options.signal?.aborted === true) throw new CompileSupersededError();
    }
    this.pdf = { data: new TextEncoder().encode('%PDF-fake'), pageHashes: ['1'], preview: false };
    return {
      status: 'success',
      hasPdf: true,
      durationMs: 1,
      log: '',
      diagnostics: [],
      compiler: 'instantex',
      fallbackReason: null,
    };
  }
  readPdf(): Promise<PdfOutput | null> {
    return Promise.resolve(this.pdf);
  }
  readReferences(): Promise<AuxReferences | null> {
    return Promise.resolve(this.references);
  }
  forwardSearch(_id: ProjectId, location: SourceLocation): Promise<readonly PdfRect[]> {
    return Promise.resolve(location.line === 1 ? [this.rect] : []);
  }
  inverseSearch(_id: ProjectId, point: PdfPoint): Promise<SourceLocation | null> {
    return Promise.resolve({
      file: 'main.tex' as SourceLocation['file'],
      line: point.page,
      column: null,
    });
  }
  discard(projectId: ProjectId): Promise<void> {
    this.discarded.push(projectId);
    return Promise.resolve();
  }
}
