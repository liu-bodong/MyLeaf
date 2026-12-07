import { describe, expect, it } from 'vitest';
import { chooseInstantex } from './instantex-command.js';

const bundled = '/repo/vendor/instantex/build/bin/instantex';
const existing =
  (...paths: string[]) =>
  (path: string) =>
    Promise.resolve(paths.includes(path));

describe('chooseInstantex', () => {
  it('uses the bundled build when MYLEAF_INSTANTEX is not set', async () => {
    expect(await chooseInstantex(undefined, bundled, existing(bundled))).toEqual({
      kind: 'enabled',
      command: bundled,
    });
    expect(await chooseInstantex('', bundled, existing(bundled))).toMatchObject({
      command: bundled,
    });
  });

  it('falls back to latexmk, with a warning, when nothing is built', async () => {
    expect(await chooseInstantex(undefined, bundled, existing())).toMatchObject({
      kind: 'disabled',
      level: 'warn',
    });
  });

  it('prefers MYLEAF_INSTANTEX and warns when it is unusable', async () => {
    expect(await chooseInstantex('/opt/ix', bundled, existing('/opt/ix', bundled))).toEqual({
      kind: 'enabled',
      command: '/opt/ix',
    });
    expect(await chooseInstantex('/opt/ix', bundled, existing(bundled))).toMatchObject({
      kind: 'disabled',
      level: 'warn',
    });
  });

  it('is turned off with MYLEAF_INSTANTEX=off', async () => {
    expect(await chooseInstantex('off', bundled, existing(bundled))).toMatchObject({
      kind: 'disabled',
    });
  });
});
