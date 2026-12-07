/**
 * HTTP API contract shared by the server and its clients. JSON bodies use the
 * domain types directly; they contain only JSON-compatible values.
 */
import type { AuxReferences } from '@myleaf/latex-syntax';
import type { CompileResult, PdfPoint, PdfRect, SourceLocation, TexEngine } from '@myleaf/compile';
import type { ProjectId } from '@myleaf/doc-model';
import type {
  ProjectFileEntry,
  ProjectPath,
  ProjectSettings,
  ProjectSummary,
} from '@myleaf/project';

export type ProjectDto = ProjectSummary;
export type FileEntryDto = ProjectFileEntry;

export interface CreateProjectRequest {
  readonly name: string;
}

/**
 * `POST /api/projects/import`: query string of a zip upload. The body is the
 * zip itself, sent as `application/zip`.
 */
export interface ImportProjectQuery {
  readonly name: string;
}

export interface UpdateProjectRequest {
  readonly name?: string;
  readonly rootFile?: string;
  /** Merged into the current settings. */
  readonly settings?: Partial<ProjectSettings>;
}

export interface MoveFileRequest {
  readonly from: string;
  readonly to: string;
}

export interface CompileRequestBody {
  readonly engine?: TexEngine;
}

/**
 * `POST /api/projects/:id/compile` answers with one JSON event per line
 * (`application/x-ndjson`): `preview` when `GET .../output.pdf` holds a
 * preview of the compile's PDF, then `result`; or `superseded` when a newer
 * compile of the project replaced this one; or `error`.
 */
export type CompileEvent =
  | { readonly type: 'preview' }
  | { readonly type: 'result'; readonly result: CompileResult }
  | { readonly type: 'superseded' }
  /** The compile could not run (not an error in the document). */
  | { readonly type: 'error'; readonly message: string };

/**
 * Headers of `GET /api/projects/:id/output.pdf`: the page hashes (comma
 * separated; absent when the compiler gives none), and `1` for a preview,
 * whose pages after the last edited one are still the previous PDF's.
 */
export const PDF_PAGE_HASHES_HEADER = 'x-myleaf-page-hashes';
export const PDF_PREVIEW_HEADER = 'x-myleaf-preview';

/** `GET /api/projects/:id/references`: numbers recorded by the latest compile; null before one. */
export type ReferencesResponse = AuxReferences | null;

export type ForwardSearchRequest = SourceLocation;

export interface ForwardSearchResponse {
  readonly rects: readonly PdfRect[];
}

export type InverseSearchRequest = PdfPoint;

export interface InverseSearchResponse {
  readonly location: SourceLocation | null;
}

/** Body of every non-2xx JSON response. */
export interface ErrorResponse {
  /** Machine-readable error kind, e.g. `ProjectNotFoundError`. */
  readonly error: string;
  readonly message: string;
}

export const TEX_ENGINES: readonly TexEngine[] = ['pdflatex', 'xelatex', 'lualatex'];

const encodePath = (path: ProjectPath) => path.split('/').map(encodeURIComponent).join('/');

/** URL paths of the API. File contents are sent and received as raw bytes. */
export const apiRoutes = {
  projects: () => '/api/projects',
  importProject: (name: string) => `/api/projects/import?name=${encodeURIComponent(name)}`,
  project: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}`,
  files: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}/files`,
  file: (id: ProjectId, path: ProjectPath) =>
    `/api/projects/${encodeURIComponent(id)}/files/${encodePath(path)}`,
  moveFile: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}/move`,
  compile: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}/compile`,
  pdf: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}/output.pdf`,
  forwardSearch: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}/synctex/forward`,
  inverseSearch: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}/synctex/inverse`,
  references: (id: ProjectId) => `/api/projects/${encodeURIComponent(id)}/references`,
} as const;
