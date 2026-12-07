# MyLeaf

An open-source, self-hostable collaborative LaTeX editor.

> **Early development.** MyLeaf runs as a single-user editor today;
> collaboration (real-time sync, comments, suggestions) is on the roadmap.

![MyLeaf in light mode: the bundled ICML 2027 sample in Visual mode, next to its compiled PDF](docs/images/screenshot.png)

## Features

- **Editor**: CodeMirror with LaTeX autocomplete, an optional vim mode, and
  three modes: Code, Visual (LaTeX rendered in place) and Clean.
- **PDF viewer**: PDF.js with SyncTeX navigation between source and PDF, and
  a document outline panel.
- **Compiling**: [InstanTeX](https://github.com/liu-bodong/instantex), a fast
  TeX engine (a paper recompiles in about 0.15 s), with TeX Live's `latexmk`
  taking over for documents InstanTeX cannot compile yet; auto-compile after
  a pause in typing, and a draft mode that shows images as boxes.
- **Projects**: file tree, drag-and-drop upload and `.zip` import.
- **Appearance**: light and dark themes, editor font and layout settings.

"MyLeaf" (and the `@myleaf/*` package scope) is a working name.

Licensed under [AGPL-3.0](LICENSE). Design decisions: [docs/adr](docs/adr/README.md).

## Development

Requirements:

- Node.js 22 (see `.nvmrc`) and corepack (bundled with Node.js).
- TeX Live with `latexmk`, `bibtex` and `synctex` on `PATH`, for compiling.
- A Rust toolchain (`cargo`), to build InstanTeX: `vendor/instantex/build.sh`.

```bash
corepack enable
pnpm install
pnpm dev          # server on 127.0.0.1:3000, web app on http://localhost:5173,
                  # with the sample project "ICML 2027 example" (samples/icml2027)
pnpm check        # format, lint, typecheck, test, build (as CI)
pnpm e2e          # end-to-end browser test (after `pnpm build`)
pnpm bench        # compile times, InstanTeX against latexmk (ADR 0017)
```

Server configuration (environment variables):

| Variable                | Default     | Purpose                                                                                            |
| ----------------------- | ----------- | -------------------------------------------------------------------------------------------------- |
| `HOST`                  | `127.0.0.1` | Address to listen on                                                                               |
| `PORT`                  | `3000`      | Port to listen on                                                                                  |
| `MYLEAF_DATA_DIR`       | `./data`    | Project files (`projects/`) and builds (`builds/`)                                                 |
| `MYLEAF_INSTANTEX`      | (unset)     | InstanTeX binary; default `vendor/instantex/build/bin/instantex`; `off` compiles with latexmk only |
| `MYLEAF_SAMPLE_PROJECT` | (unset)     | Folder to create the sample project from if missing (`pnpm dev` sets it)                           |

InstanTeX compiles (ADR 0017). Build it once with

```bash
vendor/instantex/build.sh
```

The server uses `vendor/instantex/build/bin/instantex`, or the binary
`MYLEAF_INSTANTEX` names. Documents InstanTeX cannot compile yet (PDF images,
Times and other virtual fonts) compile with `latexmk` instead, and the
compile summary says why. Without InstanTeX, everything compiles with
`latexmk`, and the server says so in its startup log.

There is no authentication yet, and compilation is hardened but not
sandboxed (see [ADR 0010](docs/adr/0010-projects-storage-and-compile-service.md)).
Only expose the server to people you trust.

| Path                       | Layer   | Purpose                                                    |
| -------------------------- | ------- | ---------------------------------------------------------- |
| `packages/doc-model`       | Domain  | Ids, actors, `TextDocument` port (text, marks, anchors)    |
| `packages/annotations`     | Domain  | Comment threads, suggestions (track changes), projections  |
| `packages/project`         | Domain  | Project paths and files, `ProjectStore` port               |
| `packages/compile`         | Domain  | `CompileBackend` port, SyncTeX types, log diagnostics      |
| `packages/api`             | Domain  | HTTP routes and DTO types shared by server and web         |
| `packages/sync-yjs`        | Adapter | `TextDocument` on Yjs                                      |
| `packages/storage-fs`      | Adapter | `ProjectStore` on the filesystem                           |
| `packages/compile-texlive` | Adapter | `CompileBackend` on InstanTeX, and on latexmk + synctex    |
| `packages/latex-syntax`    | Domain  | Structural LaTeX parser with source offsets                |
| `packages/editor-visual`   | Adapter | Visual mode: CodeMirror extension rendering LaTeX in place |
| `packages/testing`         | Testing | Port contract suites and in-memory test doubles            |
| `apps/server`              | App     | Fastify HTTP server                                        |
| `apps/web`                 | App     | React web client (CodeMirror, PDF.js)                      |
| `samples/icml2027`         | Sample  | Third-party paper loaded by `pnpm dev` for manual testing  |

Layering rules: [ADR 0009](docs/adr/0009-module-boundaries.md).

## Goals (by priority)

1. **Collaboration**: anchored comment threads with @mentions, Google-Docs-style
   suggestions (track changes) with review and resolution.
2. **AI agents as collaborators**: agents comment and suggest through the same
   API as people, exposed over MCP.
3. **Visual modes**: a readable source mode, and a clean mode that hides
   comments and renders LaTeX inline.
4. **Fast compilation**: near-instant preview.
5. **Tables**: spreadsheet-style editing and CSV import.
6. **File and component navigation** for large projects.
7. **Configurable behavior** (e.g. auto-compile triggers).

## Non-goals

- Operating a hosted service. The project provides what is needed for local,
  self-, and third-party hosting.

## Roadmap

| Phase | Scope                                                                                                                                                                                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0     | Repository skeleton, tooling, CI, data model for documents, anchors and annotations                                                                                                                                            |
| 1     | Single user: files, editor, compile (L1), PDF viewer, SyncTeX navigation                                                                                                                                                       |
| 2     | Multi-user: auth, real-time sync, presence                                                                                                                                                                                     |
| 3     | Comments, threads, suggestions                                                                                                                                                                                                 |
| 4     | AI actors and MCP server                                                                                                                                                                                                       |
| 5     | Visual modes, instant in-editor rendering (L2): visual mode in progress (ADR 0016: headings, text styles, comments, preamble, math, lists, reference chips with numbers from the last compile, figures done; PDF figures next) |
| 6     | Tables, navigation, configuration                                                                                                                                                                                              |
| —     | Configurable from the UI: engine choice, compile settings, resource limits (now environment variables)                                                                                                                         |
| —     | Fast compiles with InstanTeX, latexmk as the fallback: done (ADR 0017). Next in InstanTeX: PDF images, virtual and re-encoded fonts, SyncTeX                                                                                   |
| —     | Desktop app                                                                                                                                                                                                                    |
