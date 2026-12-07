import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { PdfPoint, PdfRect, SourceLocation } from '@myleaf/compile';
import { runProcess } from './run-process.js';
import { toProjectPath } from './workspace.js';

/**
 * Parses the `key:value` records printed by the `synctex` command-line tool
 * between `SyncTeX result begin` and `SyncTeX result end`. A new record starts
 * at every occurrence of `firstKey` (e.g. `Page` for `synctex view`).
 */
export function parseSynctexRecords(output: string, firstKey: string): Map<string, string>[] {
  const records: Map<string, string>[] = [];
  let inResult = false;
  for (const line of output.split(/\r?\n/)) {
    if (line === 'SyncTeX result begin') {
      inResult = true;
      continue;
    }
    if (line === 'SyncTeX result end') {
      break;
    }
    const separator = line.indexOf(':');
    if (!inResult || separator < 0) {
      continue;
    }
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (key === firstKey) {
      records.push(new Map());
    }
    records.at(-1)?.set(key, value);
  }
  return records;
}

/** Where a SyncTeX search runs: the PDF with its `.synctex.gz` beside it, and the directory TeX ran in. */
export interface SynctexTarget {
  /** The `synctex` command. */
  readonly command: string;
  /** The PDF; its `.synctex.gz` is next to it. */
  readonly pdf: string;
  /** The directory TeX ran in, holding the project's files. */
  readonly srcDir: string;
}

/** The boxes in the PDF typeset from a source line (`synctex view`). */
export async function synctexForward(
  target: SynctexTarget,
  location: SourceLocation,
): Promise<readonly PdfRect[]> {
  const input = join(target.srcDir, ...location.file.split('/'));
  const result = await runSynctex(target, [
    'view',
    '-i',
    `${location.line}:${location.column ?? 0}:${input}`,
    '-o',
    target.pdf,
  ]);
  return parseSynctexRecords(result, 'Page').flatMap((record) => {
    const value = (key: string) => Number(record.get(key));
    const [page, h, v, width, height] = [
      value('Page'),
      value('h'),
      value('v'),
      value('W'),
      value('H'),
    ];
    if (![page, h, v, width, height].every(Number.isFinite)) {
      return [];
    }
    // `v` is the baseline; the box extends `H` above it.
    return [{ page, x: h, y: v - height, width, height }];
  });
}

/** The source line that typeset a point of the PDF (`synctex edit`). */
export async function synctexInverse(
  target: SynctexTarget,
  point: PdfPoint,
): Promise<SourceLocation | null> {
  const result = await runSynctex(target, [
    'edit',
    '-o',
    `${point.page}:${point.x}:${point.y}:${target.pdf}`,
  ]);
  const record = parseSynctexRecords(result, 'Output')[0];
  // SyncTeX records the directory TeX ran in with symlinks resolved
  // (e.g. /private/var/... for /var/... on macOS), or as is (Windows, with
  // 8.3 short names and junctions): compare both with links resolved.
  const srcDir = await realpath(target.srcDir);
  const input = record?.get('Input') ?? '';
  const inputPath = input === '' ? '' : await realpath(resolve(srcDir, input)).catch(() => input);
  const file = toProjectPath(srcDir, inputPath);
  const line = Number(record?.get('Line'));
  const column = Number(record?.get('Column'));
  if (file === null || !Number.isInteger(line) || line < 1) {
    return null;
  }
  return { file, line, column: Number.isInteger(column) && column >= 1 ? column : null };
}

async function runSynctex(target: SynctexTarget, args: readonly string[]): Promise<string> {
  const result = await runProcess(target.command, args, {
    cwd: dirname(target.pdf),
    env: process.env,
    timeoutMs: 10_000,
  });
  return result.stdout;
}
