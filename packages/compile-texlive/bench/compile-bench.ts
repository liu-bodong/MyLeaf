/**
 * Compile-time benchmark on an 8-page paper: InstanTeX (with latexmk as its
 * fallback) against latexmk alone. Run after building: `pnpm bench`, with
 * `MYLEAF_INSTANTEX` naming the binary (default: vendor/instantex's build).
 * Set BENCH_RUNS to change repetitions.
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { InstantexCompileBackend, TexLiveCompileBackend } from '@myleaf/compile-texlive';
import type { CompileBackend, CompileResult } from '@myleaf/compile';
import { ProjectId } from '@myleaf/doc-model';
import { parseProjectPath } from '@myleaf/project';

const RUNS = Number(process.env.BENCH_RUNS ?? 5);
const paper = await readFile(new URL('paper.tex', import.meta.url), 'utf8');
const instantex =
  process.env.MYLEAF_INSTANTEX ??
  resolve(import.meta.dirname, '../../../vendor/instantex/build/bin/instantex');

/** Edits that need one pass (text) and two passes (a heading changes hyperref bookmarks). */
const EDITS = {
  'Text edit': (i: number) => paper.replace('Lorem ipsum', `Lorem ipsum ${i}`),
  'Heading edit': (i: number) =>
    paper.replace('\\section{Section 7}', `\\section{Section 7 v${i}}`),
};

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

async function scenario(backend: CompileBackend, name: string) {
  const projectId = ProjectId(`bench-${name}`);
  const compile = async (source: string): Promise<CompileResult> => {
    const result = await backend.compile({
      projectId,
      rootFile: parseProjectPath('main.tex'),
      engine: 'pdflatex',
      files: [{ path: parseProjectPath('main.tex'), content: new TextEncoder().encode(source) }],
    });
    if (!result.hasPdf) throw new Error(`Benchmark compile failed:\n${result.log.slice(-2000)}`);
    return result;
  };

  const first = await compile(paper);
  const timings: Record<string, number> = { 'First compile': first.durationMs };
  for (const [label, edit] of Object.entries(EDITS)) {
    const durations: number[] = [];
    for (let i = 1; i <= RUNS; i++) {
      const result = await compile(edit(i));
      if (result.fallbackReason !== null) {
        throw new Error(`InstanTeX fell back to latexmk: ${result.fallbackReason}`);
      }
      durations.push(result.durationMs);
    }
    timings[label] = median(durations);
  }
  timings['No change'] = (await compile(EDITS['Heading edit'](RUNS))).durationMs;
  return timings;
}

const workRoot = await mkdtemp(join(tmpdir(), 'myleaf-bench-'));
try {
  const latexmk = new TexLiveCompileBackend({ workRoot });
  const plain = await scenario(latexmk, 'latexmk');
  const fast = await scenario(
    new InstantexCompileBackend({ workRoot, command: instantex, fallback: latexmk }),
    'instantex',
  );
  const version = execFileSync('pdflatex', ['--version'], { encoding: 'utf8' }).split('\n')[0];
  console.log(
    `${version}\nMedian of ${RUNS} runs (ms), compile only (excludes network and PDF display).\n`,
  );
  console.log('| Scenario | latexmk (pdfLaTeX) | InstanTeX |');
  console.log('| --- | ---: | ---: |');
  for (const label of Object.keys(plain)) {
    console.log(`| ${label} | ${plain[label]} | ${fast[label]} |`);
  }
} finally {
  await rm(workRoot, { recursive: true, force: true });
}
