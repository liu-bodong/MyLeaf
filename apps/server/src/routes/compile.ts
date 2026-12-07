import { TEX_ENGINES } from '@myleaf/api';
import type {
  CompileRequestBody,
  CompileResponse,
  ForwardSearchRequest,
  ForwardSearchResponse,
  InverseSearchRequest,
  InverseSearchResponse,
  ReferencesResponse,
} from '@myleaf/api';
import { withDraftImages } from '@myleaf/compile';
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
    async (request): Promise<CompileResponse> => {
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
      return compiler.compile({
        projectId: id,
        rootFile: project.rootFile,
        engine: request.body?.engine ?? 'pdflatex',
        files,
      });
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
    return reply.type('application/pdf').header('cache-control', 'no-store').send(Buffer.from(pdf));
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
