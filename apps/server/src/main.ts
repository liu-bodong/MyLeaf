import { join, resolve } from 'node:path';
import { InstantexCompileBackend, TexLiveCompileBackend } from '@myleaf/compile-texlive';
import { FileSystemProjectStore } from '@myleaf/storage-fs';
import { buildApp } from './app.js';
import { chooseInstantex } from './compile/instantex-command.js';
import { seedSampleProject } from './sample-project.js';

function positiveInt(name: string, fallback: number, minimum = 1): number {
  const raw = process.env[name];
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    const kind = minimum === 0 ? 'a non-negative' : 'a positive';
    throw new Error(`${name} must be ${kind} integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

const host = process.env.HOST ?? '127.0.0.1';
const port = positiveInt('PORT', 3000);
const dataDir = resolve(process.env.MYLEAF_DATA_DIR ?? 'data');

const store = await FileSystemProjectStore.open(join(dataDir, 'projects'));

// Sample project for testing by hand; `pnpm dev` points this at samples/icml2027.
const sampleDir = process.env.MYLEAF_SAMPLE_PROJECT;
const sampleCreated =
  sampleDir !== undefined &&
  (await seedSampleProject(store, {
    dir: resolve(sampleDir),
    name: 'ICML 2027 example',
    rootFile: 'example_paper.tex',
  }));
// InstanTeX compiles (ADR 0017); latexmk compiles what it cannot, and
// everything when it is not available.
const buildsDir = join(dataDir, 'builds');
const latexmk = new TexLiveCompileBackend({ workRoot: buildsDir });
const instantex = await chooseInstantex(
  process.env.MYLEAF_INSTANTEX,
  // This file is in apps/server/{src,dist}.
  resolve(import.meta.dirname, '../../../vendor/instantex/build/bin/instantex'),
);
const compiler =
  instantex.kind === 'enabled'
    ? new InstantexCompileBackend({
        workRoot: buildsDir,
        command: instantex.command,
        fallback: latexmk,
      })
    : latexmk;
// Build InstanTeX's LaTeX format (several seconds, once per data directory)
// before serving, rather than in the first compile.
if (compiler instanceof InstantexCompileBackend) await compiler.prepare();
const compilerStatus =
  instantex.kind === 'enabled'
    ? { level: 'info' as const, message: `Compiling with InstanTeX (${instantex.command})` }
    : { level: instantex.level, message: `Compiling with latexmk only: ${instantex.reason}` };

const app = buildApp({ store, compiler }, { logger: true });
if (compiler instanceof InstantexCompileBackend) app.addHook('onClose', () => compiler.close());

// Close the server cleanly on shutdown.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
await app.listen({ host, port });
app.log.info(`Data directory: ${dataDir}`);
if (sampleCreated) app.log.info(`Sample project created from ${resolve(sampleDir)}`);
app.log[compilerStatus.level](compilerStatus.message);
