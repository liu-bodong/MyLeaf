# 0017. Compile with InstanTeX, with pdfLaTeX as the fallback

- Status: Accepted
- Date: 2026-12-07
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
preview did, with the real PDF. But InstanTeX is young: it cannot include
PDF images, virtual fonts (Times and most PostScript font packages) or
re-encoded fonts yet, and it writes no SyncTeX data.

## Decision

1. **InstanTeX compiles** (`InstantexCompileBackend`): one run per compile,
   BibTeX or Biber when the citations or `.bib` files change, and the reruns
   LaTeX asks for. It runs with `--file-line-error`, unwrapped logs, and
   documents may read and write only inside their workspace
   (`openin_any`/`openout_any`, ADR 0010).
2. **latexmk compiles what InstanTeX cannot**, automatically
   (`TexLiveCompileBackend`): when InstanTeX reports a feature it does not
   support yet, writes no PDF without an error, reports errors only outside
   the project's files (likely its own shortcoming), crashes, or for
   XeLaTeX and LuaLaTeX. The compile result names the compiler and the
   reason, and the compile summary shows it ("pdfLaTeX (InstanTeX: PDF
   inclusion is not supported yet)"). Errors in the document itself are
   shown as InstanTeX reports them, without a second compile.
3. **Source and PDF navigation** uses pdfLaTeX's SyncTeX until InstanTeX
   writes its own: the first forward or inverse search after an InstanTeX
   compile has latexmk compile the same files (about a second for a paper),
   later ones are immediate. InstanTeX typesets as pdfTeX does, so the
   positions match its PDF.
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
  this change (no precompiled preamble or single pass): about 0.9 s for a
  heading edit on the bundled ICML sample, which falls back for its PDF
  figure and Times fonts. PDF images and virtual fonts in InstanTeX are the
  next steps that move most papers onto the fast path.
- The first navigation after each InstanTeX compile waits for a pdfLaTeX
  compile, until InstanTeX writes SyncTeX data.
- Two engines stay installed (InstanTeX and TeX Live); InstanTeX reads TeX
  Live's fonts and packages, so TeX Live is needed either way.
- Data directories of earlier versions may hold `data/live/` and
  `data/builds/.images/`, which nothing uses any more and can be deleted.
