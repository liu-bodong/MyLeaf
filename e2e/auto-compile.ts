import type { Page } from '@playwright/test';

/**
 * Turns off auto-compile for the open project, for tests of what the editor
 * does between compiles: with it on, every change saves and compiles at once.
 */
export async function turnOffAutoCompile(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Compile settings' }).click();
  await page.getByRole('checkbox', { name: /Auto-compile/ }).uncheck();
  await page.getByRole('button', { name: 'Compile settings' }).click();
}
