const BEGIN_DOCUMENT = '\\begin{document}';

/**
 * Turns on graphicx's draft mode: `\includegraphics` then draws a box of the
 * image's size with its file name, without embedding the image. `\csname`
 * makes it do nothing when graphics is not loaded.
 */
export const DRAFT_IMAGES_CODE = '\\csname Gin@drafttrue\\endcsname';

/** Index of the first `\begin{document}` outside a comment in `text`, or -1. */
function beginDocumentIndex(text: string): number {
  let lineStart = 0;
  while (lineStart < text.length) {
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = text.length;
    // The line without its comment (an unescaped `%`).
    let end = lineEnd;
    for (let i = lineStart; i < lineEnd; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '%') {
        end = i;
        break;
      }
    }
    const index = text.slice(lineStart, end).indexOf(BEGIN_DOCUMENT);
    if (index >= 0) return lineStart + index;
    lineStart = lineEnd + 1;
  }
  return -1;
}

/**
 * The root file with graphicx's draft mode turned on right after its first
 * `\begin{document}`, or the file unchanged without one. The code goes on
 * the same line, so line numbers (errors, SyncTeX) stay the same, and the
 * preamble stays the same, so InstanTeX keeps resuming from its snapshot.
 */
export function withDraftImages(source: Uint8Array): Uint8Array {
  // One character per byte, so string indices are byte offsets.
  let text = '';
  for (let i = 0; i < source.length; i += 8192) {
    text += String.fromCharCode(...source.subarray(i, i + 8192));
  }
  const index = beginDocumentIndex(text);
  if (index < 0) return source;
  const at = index + BEGIN_DOCUMENT.length;
  const code = Uint8Array.from(DRAFT_IMAGES_CODE, (char) => char.charCodeAt(0));
  const result = new Uint8Array(source.length + code.length);
  result.set(source.subarray(0, at));
  result.set(code, at);
  result.set(source.subarray(at), at + code.length);
  return result;
}
