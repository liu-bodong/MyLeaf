import { PDF_PAGE_HASHES_HEADER, PDF_PREVIEW_HEADER, TEX_ENGINES } from '@myleaf/api';
import type {
  CompileEvent,
  CompileRequestBody,
  ForwardSearchRequest,
  ForwardSearchResponse,
  InverseSearchRequest,
  InverseSearchResponse,
  ReferencesResponse,
} from '@myleaf/api';
import { CompileSupersededError, withDraftImages } from '@myleaf/compile';
import type { CompileBackend } from '@myleaf/compile';
import { ProjectId } from '@myleaf/doc-model';
import { ProjectNotFoundError, parseProjectPath } from '@myleaf/project';
import type { ProjectStore } from '@myleaf/project';
import type { FastifyInstance } from 'fastify';

interface IdParams {
  readonly id: string;
}

export function registerCompileRoutes(
  app: FastifyInstance,
  store: ProjectStore,
  compiler: CompileBackend,
): void {
  /** The running compile of each project, which a newer compile supersedes. */
  const running = new Map<ProjectId, AbortController>();

  app.post<{ Params: IdParams; Body: CompileRequestBody | undefined }>(
    '/api/projects/:id/compile',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          properties: {
            engine: { type: 'string', enum: [...TEX_ENGINES] },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const id = ProjectId(request.params.id);
      const project = await store.getProject(id);
      if (project === null) {
        throw new ProjectNotFoundError(id);
      }
      const entries = await store.listFiles(id);
      // Draft images: graphicx's draft mode, turned on in the root file.
      const draft = project.settings.draftImages;
      const files = await Promise.all(
        entries.map(async ({ path }) => {
          const content = await store.readFile(id, path);
          return {
            path,
            content: draft && path === project.rootFile ? withDraftImages(content) : content,
          };
        }),
      );
      running.get(id)?.abort();
      const controller = new AbortController();
      running.set(id, controller);
      // Events as they come: a preview, then the result.
      reply.hijack();
      reply.raw.writeHead(200, {
        'content-type': 'application/x-ndjson',
        'cache-control': 'no-store',
      });
      const send = (event: CompileEvent) => reply.raw.write(`${JSON.stringify(event)}\n`);
      try {
        const result = await compiler.compile(
          {
            projectId: id,
            rootFile: project.rootFile,
            engine: request.body?.engine ?? 'pdflatex',
            files,
          },
          { signal: controller.signal, onPreview: () => send({ type: 'preview' }) },
        );
        send({ type: 'result', result });
      } catch (error) {
        if (error instanceof CompileSupersededError) send({ type: 'superseded' });
        else {
          request.log.error(error);
          send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
        }
      } finally {
        if (running.get(id) === controller) running.delete(id);
        reply.raw.end();
      }
    },
  );

  app.get<{ Params: IdParams }>(
    '/api/projects/:id/references',
    (request): Promise<ReferencesResponse> => compiler.readReferences(ProjectId(request.params.id)),
  );

  app.get<{ Params: IdParams }>('/api/projects/:id/output.pdf', async (request, reply) => {
    const pdf = await compiler.readPdf(ProjectId(request.params.id));
    if (pdf === null) {
      return reply.status(404).send({ error: 'NoOutput', message: 'No PDF has been compiled yet' });
    }
    if (pdf.pageHashes !== null) reply.header(PDF_PAGE_HASHES_HEADER, pdf.pageHashes.join(','));
    if (pdf.preview) reply.header(PDF_PREVIEW_HEADER, '1');
    return reply
      .type('application/pdf')
      .header('cache-control', 'no-store')
      .send(Buffer.from(pdf.data));
  });

  app.post<{ Params: IdParams; Body: ForwardSearchRequest }>(
    '/api/projects/:id/synctex/forward',
    {
      schema: {
        body: {
          type: 'object',
          required: ['file', 'line', 'column'],
          properties: {
            file: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
            column: { type: ['integer', 'null'], minimum: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request): Promise<ForwardSearchResponse> => {
      const { file, line, column } = request.body;
      const rects = await compiler.forwardSearch(ProjectId(request.params.id), {
        file: parseProjectPath(file),
        line,
        column,
      });
      return { rects };
    },
  );

  app.post<{ Params: IdParams; Body: InverseSearchRequest }>(
    '/api/projects/:id/synctex/inverse',
    {
      schema: {
        body: {
          type: 'object',
          required: ['page', 'x', 'y'],
          properties: {
            page: { type: 'integer', minimum: 1 },
            x: { type: 'number' },
            y: { type: 'number' },
          },
          additionalProperties: false,
        },
      },
    },
    async (request): Promise<InverseSearchResponse> => ({
      location: await compiler.inverseSearch(ProjectId(request.params.id), request.body),
    }),
  );
}
