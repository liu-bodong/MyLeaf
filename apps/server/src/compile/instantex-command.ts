import { constants } from 'node:fs';
import { access } from 'node:fs/promises';

export type InstantexChoice =
  | { readonly kind: 'enabled'; readonly command: string }
  /** `warn`: configured but unusable. `info`: not configured or not built. */
  | { readonly kind: 'disabled'; readonly level: 'warn' | 'info'; readonly reason: string };

const isExecutable = (path: string) =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );

/**
 * Picks the InstanTeX binary (ADR 0017): `MYLEAF_INSTANTEX` if set (`off`
 * compiles everything with latexmk), otherwise the build of
 * vendor/instantex/build.sh at `bundledPath` if it exists.
 */
export async function chooseInstantex(
  configured: string | undefined,
  bundledPath: string,
  executable: (path: string) => Promise<boolean> = isExecutable,
): Promise<InstantexChoice> {
  if (configured === 'off') {
    return { kind: 'disabled', level: 'info', reason: 'MYLEAF_INSTANTEX is off' };
  }
  if (configured !== undefined && configured !== '') {
    return (await executable(configured))
      ? { kind: 'enabled', command: configured }
      : {
          kind: 'disabled',
          level: 'warn',
          reason: `MYLEAF_INSTANTEX (${configured}) is not an executable file; build it with vendor/instantex/build.sh`,
        };
  }
  return (await executable(bundledPath))
    ? { kind: 'enabled', command: bundledPath }
    : {
        kind: 'disabled',
        level: 'warn',
        reason: `InstanTeX is not built (run vendor/instantex/build.sh, or set MYLEAF_INSTANTEX)`,
      };
}
