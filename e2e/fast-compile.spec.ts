import { expect, test } from '@playwright/test';

test('auto-compile updates the PDF as you type, compiled by InstanTeX', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('New project name').fill('Auto-compile');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.locator('.cm-content')).toContainText('Start writing here.');

  // On by default.
  await page.getByRole('button', { name: 'Compile settings' }).click();
  await expect(page.getByRole('checkbox', { name: /Auto-compile/ })).toBeChecked();
  await page.getByRole('button', { name: 'Compile settings' }).click();

  // Typing alone triggers compiles.
  const editor = page.locator('.cm-content');
  await page.locator('.cm-line', { hasText: 'Start writing here.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' First edit.');
  await expect(page.locator('.pdf-page canvas')).toHaveCount(1);
  await expect(page.getByTestId('compiler')).toHaveText('· InstanTeX');

  // Fast typing: each change compiles, replacing the compile before it.
  await page.keyboard.type(' Second edit.', { delay: 20 });
  await expect(page.locator('.diagnostics .status')).toHaveText('success');
  await expect(page.getByTestId('compiler')).toHaveText('· InstanTeX');
  await expect(editor).toContainText('Second edit.');

  // The setting persists.
  await page.getByRole('button', { name: 'Compile settings' }).click();
  await page.getByRole('checkbox', { name: /Auto-compile/ }).uncheck();
  await page.reload();
  await page.getByRole('button', { name: 'Compile settings' }).click();
  await expect(page.getByRole('checkbox', { name: /Auto-compile/ })).not.toBeChecked();
});
