import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CompileSupersededError } from '@myleaf/compile';
import type { CompileBackend, CompileRequest } from '@myleaf/compile';
import { ProjectId } from '@myleaf/doc-model';
import { parseProjectPath } from '@myleaf/project';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InstantexCompileBackend } from './instantex-compile-backend.js';
import { withoutFilePathEntries } from './run-process.js';
import { testPng } from './test-png.js';
import { TexLiveCompileBackend } from './tex-live-compile-backend.js';

const hasTexLive = (() => {
  try {
    execFileSync('latexmk', ['-v'], { stdio: 'ignore', env: withoutFilePathEntries(process.env) });
    return true;
  } catch {
    return false;
  }
})();

/** MYLEAF_INSTANTEX, or vendor/instantex's build (vendor/instantex/build.sh). */
const instantex =
  process.env.MYLEAF_INSTANTEX ??
  resolve(import.meta.dirname, '../../../vendor/instantex/build/bin/instantex');
const hasInstantex = existsSync(instantex);
/** Shared by test runs: InstanTeX builds its LaTeX format into it once. */
const INSTANTEX_CACHE = join(tmpdir(), 'myleaf-test-instantex-cache');

/** Builds InstanTeX's LaTeX format (about 5 s, once per cache) before the tests time compiles. */
async function warmInstantex(): Promise<void> {
  if (!hasInstantex) return;
  const workRoot = await mkdtemp(join(tmpdir(), 'myleaf-instantex-warm-'));
  try {
    await new InstantexCompileBackend({
      workRoot,
      command: instantex,
      fallback: new TexLiveCompileBackend({ workRoot }),
      cacheDir: INSTANTEX_CACHE,
    }).prepare();
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

/** A 20×20 interlaced PNG, which InstanTeX cannot include yet. */
const INTERLACED_PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAABQAAAAUAQMAAAHAQL/YAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gwHAzcp89/B/QAAAAxJREFUCNdjYKArAAAAbwABXxxlfwAAAABJRU5ErkJggg==',
    'base64',
  ),
);

const encoder = new TextEncoder();
const file = (path: string, content: string) => ({
  path: parseProjectPath(path),
  content: encoder.encode(content),
});

const MAIN = String.raw`\documentclass{article}
\begin{document}
Hello from the root file.

\input{chapters/one}
\end{document}
`;
const CHAPTER = 'Text of chapter one.\n';
/** A document with an index, a glossary, acronyms and a nomenclature. */
const INDEXED = String.raw`\documentclass{article}
\usepackage[acronym]{glossaries}
\usepackage{nomencl}
\usepackage{makeidx}
\makeindex
\makeglossaries
\makenomenclature
\newglossaryentry{tex}{name=TeX,description={a typesetting system}}
\newacronym{pdf}{PDF}{portable document format}
\begin{document}
\gls{tex} and \gls{pdf}.\index{alpha}\nomenclature{$c$}{speed of light}
\printglossaries
\printnomenclature
\printindex
\end{document}
`;

interface Setup {
  readonly name: string;
  readonly available: boolean;
  readonly create: (workRoot: string, timeoutMs: number) => CompileBackend;
  /** Where the backend copies a project's files. */
  readonly srcDir: (workRoot: string, projectId: ProjectId) => string;
}

const latexmk = (workRoot: string, timeoutMs: number) =>
  new TexLiveCompileBackend({ workRoot, timeoutMs });

const SETUPS: readonly Setup[] = [
  {
    name: 'TexLiveCompileBackend (requires TeX Live)',
    available: hasTexLive,
    create: latexmk,
    srcDir: (workRoot, projectId) => join(workRoot, projectId, 'src'),
  },
  {
    name: 'InstantexCompileBackend (requires TeX Live and InstanTeX)',
    available: hasTexLive && hasInstantex,
    create: (workRoot, timeoutMs) =>
      new InstantexCompileBackend({
        workRoot,
        command: instantex,
        fallback: latexmk(workRoot, timeoutMs),
        timeoutMs,
        cacheDir: INSTANTEX_CACHE,
      }),
    srcDir: (workRoot, projectId) => join(workRoot, projectId, 'instantex'),
  },
];

describe.each(SETUPS)('$name', ({ available, create, srcDir }) => {
  if (!available) {
    it.skip('needs its programs', () => undefined);
    return;
  }
  let workRoot: string;
  let backend: CompileBackend;
  let nextId = 0;

  const request = (
    files: CompileRequest['files'],
    projectId = ProjectId(`p${nextId++}`),
    overrides: Partial<CompileRequest> = {},
  ): CompileRequest => ({
    projectId,
    rootFile: parseProjectPath('main.tex'),
    engine: 'pdflatex',
    files,
    ...overrides,
  });

  let tempDir: string;

  beforeAll(async () => {
    await warmInstantex();
    tempDir = await mkdtemp(join(tmpdir(), 'myleaf-compile-'));
    // Reached through a symlink, like macOS's /var -> /private/var: SyncTeX
    // reports paths with symlinks resolved.
    await mkdir(join(tempDir, 'real'));
    // A junction on Windows, where symlinks need Developer Mode; ignored elsewhere.
    await symlink(join(tempDir, 'real'), join(tempDir, 'link'), 'junction');
    workRoot = join(tempDir, 'link');
    backend = create(workRoot, 20_000);
  }, 120_000);

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('compiles a multi-file document to PDF', async () => {
    const req = request([file('main.tex', MAIN), file('chapters/one.tex', CHAPTER)]);
    const result = await backend.compile(req);

    expect(result).toMatchObject({ status: 'success', hasPdf: true });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const pdf = await backend.readPdf(req.projectId);
    expect(new TextDecoder().decode(pdf?.data.slice(0, 5))).toBe('%PDF-');
  });

  it('reports errors with their project file and line', async () => {
    const result = await backend.compile(
      request([file('main.tex', MAIN), file('chapters/one.tex', 'Fine.\n\n\\undefinedmacro\n')]),
    );
    expect(result.status).toBe('failure');
    expect(result.diagnostics).toContainEqual({
      severity: 'error',
      message: 'Undefined control sequence.',
      file: 'chapters/one.tex',
      line: 3,
    });
  });

  it('maps between source and PDF positions', async () => {
    const req = request([file('main.tex', MAIN), file('chapters/one.tex', CHAPTER)]);
    await backend.compile(req);

    const rects = await backend.forwardSearch(req.projectId, {
      file: parseProjectPath('chapters/one.tex'),
      line: 1,
      column: null,
    });
    expect(rects.length).toBeGreaterThan(0);
    const [rect] = rects;
    expect(rect).toMatchObject({ page: 1 });

    const location = await backend.inverseSearch(req.projectId, {
      page: 1,
      x: rect!.x + 10,
      y: rect!.y + rect!.height / 2,
    });
    expect(location).toMatchObject({ file: 'chapters/one.tex', line: 1 });
  });

  it('keeps unchanged files and removes deleted ones between compiles', async () => {
    const projectId = ProjectId('incremental');
    const srcFile = (path: string) => join(srcDir(workRoot, projectId), ...path.split('/'));
    await backend.compile(
      request(
        [file('main.tex', MAIN), file('chapters/one.tex', CHAPTER), file('old.tex', 'x')],
        projectId,
      ),
    );
    const before = await stat(srcFile('chapters/one.tex'));

    await backend.compile(
      request([file('main.tex', `${MAIN}%`), file('chapters/one.tex', CHAPTER)], projectId),
    );

    expect((await stat(srcFile('chapters/one.tex'))).mtimeMs).toBe(before.mtimeMs);
    await expect(stat(srcFile('old.tex'))).rejects.toThrow();
  });

  it('does not let documents read files outside the project', async () => {
    const result = await backend.compile(
      request([
        file(
          'main.tex',
          '\\documentclass{article}\\begin{document}\\input{/etc/hostname}\\end{document}',
        ),
      ]),
    );
    expect(result.status).toBe('failure');
    expect(result.log).toContain("File `/etc/hostname.tex' not found");
  });

  it('stops runaway compiles', async () => {
    const runaway = create(workRoot, 1_500);
    const result = await runaway.compile(
      request([
        file(
          'main.tex',
          '\\documentclass{article}\\begin{document}\\loop\\iftrue\\repeat\\end{document}',
        ),
      ]),
    );
    expect(result.status).toBe('timeout');
  });

  it('makes the index, glossaries and nomenclature', async () => {
    const result = await backend.compile(request([file('main.tex', INDEXED)]));

    expect(result).toMatchObject({ status: 'success', hasPdf: true });
    // LaTeX reads each file that makeindex wrote, and says so when one is missing.
    for (const made of ['main.ind', 'main.gls', 'main.acr', 'main.nls']) {
      expect(result.log).toContain(made);
      expect(result.log).not.toContain(`No file ${made}`);
    }
  });

  it('reports the labels and citations of the latest compile', async () => {
    const main = String.raw`\documentclass{article}
\usepackage{natbib}
\usepackage{cleveref}
\begin{document}
\section{One}\label{sec:one}
See \cref{sec:one}, \cref{sec:two} and \citet{knuth}.
\include{chapter}
\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}
`;
    const chapter = String.raw`\section{Two}\label{sec:two}`;
    const refs = '@book{knuth, author = {Donald Knuth}, title = {The TeXbook}, year = {1984}}\n';
    const req = request([
      file('main.tex', main),
      file('chapter.tex', chapter),
      file('refs.bib', refs),
    ]);
    expect(await backend.readReferences(req.projectId)).toBeNull();
    await backend.compile(req);
    const references = await backend.readReferences(req.projectId);
    expect(references?.labels).toEqual({
      'sec:one': { number: '1', page: '1', type: 'section' },
      // From chapter.aux, read through \@input.
      'sec:two': { number: '2', page: '2', type: 'section' },
    });
    expect(references?.citations).toEqual({
      knuth: { number: '1', year: '1984', authors: 'Knuth' },
    });
  });

  it("uses a project's .bbl when its .bib file is missing, as arXiv sources come", async () => {
    const main = String.raw`\documentclass{article}
\usepackage{natbib}
\begin{document}
See \citet{knuth}.
\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}
`;
    const bbl = String.raw`\begin{thebibliography}{1}
\bibitem[Knuth(1984)]{knuth} Donald Knuth. \newblock \emph{The TeXbook}. 1984.
\end{thebibliography}
`;
    const result = await backend.compile(request([file('main.tex', main), file('main.bbl', bbl)]));
    expect(result.status).toBe('success');
    // BibTeX, without refs.bib, would empty the bibliography.
    expect(result.diagnostics.filter((d) => d.severity !== 'info')).toEqual([]);
  });

  it('has no output before the first compile and after discard', async () => {
    const req = request([file('main.tex', MAIN), file('chapters/one.tex', CHAPTER)]);
    expect(await backend.readPdf(req.projectId)).toBeNull();
    await backend.compile(req);
    await backend.discard(req.projectId);
    expect(await backend.readPdf(req.projectId)).toBeNull();
  });
});

describe.skipIf(!hasTexLive || !hasInstantex)('InstantexCompileBackend fallback', () => {
  let workRoot: string;
  let backend: InstantexCompileBackend;
  let nextId = 0;
  const request = (
    files: CompileRequest['files'],
    overrides: Partial<CompileRequest> = {},
  ): CompileRequest => ({
    projectId: ProjectId(`f${nextId++}`),
    rootFile: parseProjectPath('main.tex'),
    engine: 'pdflatex',
    files,
    ...overrides,
  });
  const pdfText = async (projectId: ProjectId) =>
    Buffer.from((await backend.readPdf(projectId))?.data ?? []).toString('latin1');

  beforeAll(async () => {
    await warmInstantex();
    workRoot = await mkdtemp(join(tmpdir(), 'myleaf-fallback-'));
    backend = new InstantexCompileBackend({
      workRoot,
      command: instantex,
      fallback: new TexLiveCompileBackend({ workRoot, timeoutMs: 20_000 }),
      timeoutMs: 20_000,
      cacheDir: INSTANTEX_CACHE,
    });
  }, 120_000);

  afterAll(async () => {
    await rm(workRoot, { recursive: true, force: true });
  });

  it("maps InstanTeX's PDF to the source with its own SyncTeX data", async () => {
    const req = request([file('main.tex', MAIN), file('chapters/one.tex', CHAPTER)]);
    expect(await backend.compile(req)).toMatchObject({ status: 'success', compiler: 'instantex' });
    const rects = await backend.forwardSearch(req.projectId, {
      file: parseProjectPath('chapters/one.tex'),
      line: 1,
      column: null,
    });
    expect(rects).toEqual([expect.objectContaining({ page: 1 })]);
    const [rect] = rects;
    expect(
      await backend.inverseSearch(req.projectId, {
        page: 1,
        x: rect!.x + 10,
        y: rect!.y + rect!.height / 2,
      }),
    ).toMatchObject({ file: 'chapters/one.tex', line: 1 });
    // No pdfLaTeX run for it.
    await expect(stat(join(workRoot, req.projectId, 'out'))).rejects.toThrow();
  });

  it('previews the pages with an edit before the compile ends, and stops when superseded', async () => {
    // Twelve pages of paragraphs, one per source line.
    const paragraph = 'Words of a paragraph that fills some lines on the page. '.repeat(12);
    const doc = (last: string) =>
      String.raw`\documentclass{article}
\begin{document}
${Array.from({ length: 60 }, () => paragraph).join('\n\n')}

${last}
\end{document}
`;
    const req = request([file('main.tex', doc('The end.'))]);
    expect(await backend.compile(req)).toMatchObject({ status: 'success', compiler: 'instantex' });
    const final = await backend.readPdf(req.projectId);
    expect(final).toMatchObject({ preview: false });
    const pages = final?.pageHashes?.length ?? 0;
    expect(pages).toBeGreaterThan(8);

    // An edit on the last page: the run resumes near it, and previews it.
    const previews: (readonly string[] | null)[] = [];
    const edited = { ...req, files: [file('main.tex', doc('The very end.'))] };
    const result = await backend.compile(edited, {
      onPreview: () => {
        void backend.readPdf(req.projectId).then((pdf) => {
          expect(pdf?.preview).toBe(true);
          previews.push(pdf?.pageHashes ?? null);
        });
      },
    });
    expect(result).toMatchObject({ status: 'success' });
    await expect.poll(() => previews.length).toBe(1);
    const after = await backend.readPdf(req.projectId);
    expect(after?.pageHashes).toHaveLength(pages);
    // Only the last page looks different.
    expect(after?.pageHashes?.filter((hash, i) => hash !== final?.pageHashes?.[i])).toHaveLength(1);
    expect(previews[0]).toEqual(after?.pageHashes);

    // A compile whose signal is aborted ends superseded; the next one runs.
    const controller = new AbortController();
    controller.abort();
    await expect(
      backend.compile(
        { ...req, files: [file('main.tex', doc('Stop.'))] },
        { signal: controller.signal },
      ),
    ).rejects.toThrow(CompileSupersededError);
    expect(await backend.compile(req)).toMatchObject({ status: 'success' });
    expect(await pdfText(req.projectId)).toContain('%PDF-');
  });

  it('compiles PDF figures and Times fonts itself', async () => {
    const pdfImage = new TextEncoder().encode(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 20 20]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
    );
    const result = await backend.compile(
      request([
        file(
          'main.tex',
          String.raw`\documentclass{article}
\usepackage{graphicx,mathptmx}
\begin{document}
Times: \includegraphics{plot.pdf}
\end{document}
`,
        ),
        { path: parseProjectPath('plot.pdf'), content: pdfImage },
      ]),
    );
    expect(result).toMatchObject({ status: 'success', compiler: 'instantex', hasPdf: true });
  });

  it('compiles with latexmk what InstanTeX does not support, until it can again', async () => {
    const figure = (name: string) => String.raw`\documentclass{article}
\usepackage{graphicx}
\begin{document}
Figure: \includegraphics{${name}}
\end{document}
`;
    const projectId = ProjectId('fallback-interlaced-png');
    const withInterlaced = await backend.compile(
      request(
        [
          file('main.tex', figure('plot.png')),
          { path: parseProjectPath('plot.png'), content: INTERLACED_PNG },
        ],
        { projectId },
      ),
    );
    expect(withInterlaced).toMatchObject({
      hasPdf: true,
      compiler: 'latexmk',
      fallbackReason: 'InstanTeX: interlaced PNG images are not supported yet',
    });
    expect(
      await backend.forwardSearch(projectId, {
        file: parseProjectPath('main.tex'),
        line: 4,
        column: null,
      }),
    ).not.toEqual([]);

    // A plain PNG instead: InstanTeX compiles it again.
    const withPng = await backend.compile(
      request(
        [
          file('main.tex', figure('plot.png')),
          { path: parseProjectPath('plot.png'), content: testPng(30, 20) },
        ],
        { projectId },
      ),
    );
    expect(withPng).toMatchObject({ hasPdf: true, compiler: 'instantex', fallbackReason: null });
    expect(await pdfText(projectId)).toMatch(/\/Subtype\s*\/Image/);
    expect(
      await backend.forwardSearch(projectId, {
        file: parseProjectPath('main.tex'),
        line: 4,
        column: null,
      }),
    ).not.toEqual([]);
  });

  it('reports errors in the document without falling back', async () => {
    const result = await backend.compile(
      request([
        file('main.tex', '\\documentclass{article}\n\\begin{document}\n\\oops\n\\end{document}\n'),
      ]),
    );
    expect(result).toMatchObject({ status: 'failure', compiler: 'instantex', hasPdf: false });
    expect(result.diagnostics).toContainEqual({
      severity: 'error',
      message: 'Undefined control sequence.',
      file: 'main.tex',
      line: 3,
    });
  });

  it('compiles other engines with latexmk, without a reason to show', async () => {
    const result = await backend.compile(
      request([file('main.tex', MAIN), file('chapters/one.tex', CHAPTER)], { engine: 'lualatex' }),
    );
    expect(result).toMatchObject({ compiler: 'latexmk', fallbackReason: null });
  });

  it('runs makeindex again only when the index entries change', async () => {
    const projectId = ProjectId('makeindex-reruns');
    const compile = (content: string) =>
      backend.compile(request([file('main.tex', content)], { projectId }));
    const ind = join(workRoot, projectId, 'instantex', 'main.ind');

    expect((await compile(INDEXED)).compiler).toBe('instantex');
    expect(await readFile(ind, 'utf8')).toContain('alpha');
    const indTime = (await stat(ind)).mtimeMs;
    await compile(`${INDEXED}%`);
    expect((await stat(ind)).mtimeMs).toBe(indTime);

    await compile(INDEXED.replace('\\index{alpha}', '\\index{beta}'));
    expect(await readFile(ind, 'utf8')).toContain('beta');
  });

  it('runs BibTeX again only when the citations or .bib files change', async () => {
    const projectId = ProjectId('bibtex-reruns');
    const main = (cite: string) => String.raw`\documentclass{article}
\begin{document}
See \cite{${cite}}.
\bibliographystyle{plain}
\bibliography{refs}
\end{document}
`;
    const refs = String.raw`@book{knuth, author = {Donald Knuth}, title = {The TeXbook}, year = {1984}}
@book{lamport, author = {Leslie Lamport}, title = {LaTeX}, year = {1994}}
`;
    const compile = (cite: string) =>
      backend.compile(
        request([file('main.tex', main(cite)), file('refs.bib', refs)], { projectId }),
      );
    const bbl = () => readFile(join(workRoot, projectId, 'instantex', 'main.bbl'), 'utf8');
    const undefinedCitations = (result: { diagnostics: readonly { message: string }[] }) =>
      result.diagnostics.filter((d) => /Citation .* undefined/.test(d.message)).length;

    const first = await compile('knuth');
    expect(first.compiler).toBe('instantex');
    expect(undefinedCitations(first)).toBe(0);
    expect(await bbl()).toContain('\\bibitem{knuth}');
    const bblTime = (await stat(join(workRoot, projectId, 'instantex', 'main.bbl'))).mtimeMs;
    await compile('knuth');
    expect((await stat(join(workRoot, projectId, 'instantex', 'main.bbl'))).mtimeMs).toBe(bblTime);

    const changed = await compile('lamport');
    expect(undefinedCitations(changed)).toBe(0);
    expect(await bbl()).toContain('\\bibitem{lamport}');
  });
});
