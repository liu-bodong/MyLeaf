# 0017. Compile with InstanTeX, with pdfLaTeX as the fallback

- Status: Accepted
- Date: 2026-12-07 (updated the same day for InstanTeX's PDF figures, fonts and SyncTeX)
- Supersedes: ADR 0011 (fast pdfLaTeX compiles), ADR 0012 and ADR 0014 (live preview)

## Context

MyLeaf made pdfLaTeX fast in two ways: compiles with a precompiled preamble,
one pass while editing and converted images (ADR 0011), and live preview on
a patched TeXpresso or a patched pdfTeX that typesets as you type (ADRs 0012,
0014). Both cost a lot to keep: two patched engines built from source (over
4 minutes in CI), a WebSocket protocol, a MuPDF renderer in the browser, and
settings that only make sense for one engine.

[InstanTeX](https://github.com/liu-bodong/instantex) is a port of TeX and
pdfTeX to Rust. It resumes each run from a snapshot of the state after the
preamble, so a whole pdfLaTeX document compiles several times faster than
with pdfLaTeX. On the 8-page benchmark paper (`pnpm bench`, median of 5,
compile only):

| Scenario     | latexmk (pdfLaTeX) | InstanTeX |
| ------------ | -----------------: | --------: |
| Text edit    |             624 ms |    151 ms |
| Heading edit |            1159 ms |    294 ms |

At that speed, compiling after a short pause in typing does what live
preview did, with the real PDF. InstanTeX includes PNG, JPEG and PDF
figures, converts `.eps` figures, embeds virtual and re-encoded fonts (Times
and other PostScript font packages) and writes SyncTeX data. It is young, so
some documents still need pdfLaTeX: interlaced PNGs, fonts it cannot embed,
and its own bugs.

## Decision

1. **InstanTeX compiles** (`InstantexCompileBackend`): one run per compile,
   BibTeX or Biber when the citations or `.bib` files change, makeindex
   when the index, glossary (glossaries package) or nomenclature (nomencl)
   entries change, and the reruns LaTeX asks for. latexmk makes glossaries
   and nomenclatures too, with the same rules passed with `-e`. It runs with `--file-line-error`, `--synctex` and
   unwrapped logs. Documents may read and write only inside their workspace
   (`openin_any`/`openout_any`, ADR 0010), and `\write18` runs as pdflatex
   runs it by default: only TeX Live's `shell_escape_commands` (such as
   `repstopdf` for `.eps` figures), without a shell.
2. **latexmk compiles what InstanTeX cannot**, automatically
   (`TexLiveCompileBackend`): when InstanTeX reports a feature it does not
   support yet or warns that its PDF differs from pdfTeX's (a font it could
   not embed), writes no PDF without an error, reports errors only outside
   the project's files (likely its own shortcoming), crashes, or for
   XeLaTeX and LuaLaTeX. The compile result names the compiler and the
   reason, and the compile summary shows it ("pdfLaTeX (InstanTeX:
   interlaced PNG images are not supported yet)"). Errors in the document itself are
   shown as InstanTeX reports them, without a second compile.
3. **Source and PDF navigation** uses the SyncTeX data of whichever compiler
   made the PDF, with the `synctex` tool.
4. **Removed**: live preview (both engines, the Live switch, its settings and
   benchmarks), the precompiled preamble, single-pass compiles and converted
   images. Draft images stay: they are a project setting applied to the
   files sent to the compiler. Auto-compile waits 0.5 s instead of 1 s by
   default.
5. **Binary**: `vendor/instantex/build.sh` builds a pinned commit with cargo;
   `MYLEAF_INSTANTEX` names another binary, or `off`. Without one, latexmk
   compiles everything and the server says so at startup.

## Consequences

- Documents InstanTeX handles compile in about 0.15–0.3 s, close to what live
  preview showed, with the same PDF the download gives.
- Documents that fall back compile with plain latexmk, slower than before
  this change (no precompiled preamble or single pass). The bundled ICML
  sample, which fell back for its PDF figure and Times fonts, now compiles
  with InstanTeX.
- Two engines stay installed (InstanTeX and TeX Live); InstanTeX reads TeX
  Live's fonts and packages, so TeX Live is needed either way.
- Data directories of earlier versions may hold `data/live/` and
  `data/builds/.images/`, which nothing uses any more and can be deleted.
