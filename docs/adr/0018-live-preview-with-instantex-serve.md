# 0018. Live preview with a running InstanTeX

- Status: Accepted
- Date: 2026-12-07
- Amends: ADR 0017, point 4 (auto-compile waits 0.5 s)

## Context

With ADR 0017, a keystroke reached the PDF in about 1 s on the ICML sample:
auto-compile (off by default) waited for a pause in typing, each compile
started a new InstanTeX process that typeset the whole document, and the
viewer reloaded and redrew the whole PDF. Typst-style live preview needs the
edited page on screen in well under half a second while typing.

InstanTeX's `--serve` mode keeps one engine running per document. During each
run it keeps snapshots of the engine after each page and every 20 ms; the next
run resumes from the last snapshot before the edit, writes a preview PDF as
soon as the page with the edited line ships, then finishes the document. Each
shipped page carries a hash of its content, the same in the preview and the
final PDF.

## Decision

1. **One running InstanTeX per project** (`InstantexServer`): started by the
   first compile, stopped after 10 minutes without one. A compile that fails
   or that InstanTeX cannot handle falls back to latexmk as before.
2. **Compile on every change**: auto-compile is on by default and compiles as
   soon as the change is saved, with no delay. A new compile of a project
   stops the one still running; the stopped request answers `superseded`.
3. **Streamed results**: `POST /compile` answers with newline-delimited JSON
   events: `preview` (an early PDF is ready), then `result`, `superseded` or
   `error`. The latest PDF (preview or final) is kept in memory and served
   with its page hashes (`x-myleaf-page-hashes`) and whether it is a preview
   (`x-myleaf-preview`).
4. **Redraw only changed pages**: the viewer shows the preview's pages and
   keeps the previous PDF's later pages until the final PDF arrives, redraws
   only pages whose hash changed, and keeps the old drawing on screen until
   the new one is complete. Scroll position is kept.
5. **Removed**: the auto-compile delay and its setting.

## Consequences

- On the ICML sample, a keystroke reaches the PDF in about 0.17–0.19 s
  (median, Chromium, pages 1, 3 and 5), down from about 1 s; the preview
  itself is ready about 0.1 s after the keystroke.
- Each open project keeps an InstanTeX process with its snapshots, about
  350 MB on the ICML sample, until 10 minutes after its last compile.
- Projects created before this change keep their stored auto-compile setting
  (off unless turned on).
- latexmk compiles are not interrupted earlier than before; they still run to
  the end when superseded.
