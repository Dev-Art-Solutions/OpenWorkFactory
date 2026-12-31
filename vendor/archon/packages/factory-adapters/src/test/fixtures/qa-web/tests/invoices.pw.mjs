import { expect, test } from '@playwright/test';

test('shows the invoices page', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Invoices');
});

test('adding an invoice raises the total', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add invoice of 25' }).click();
  await page.getByRole('button', { name: 'Add invoice of 25' }).click();
  await expect(page.locator('#total')).toHaveText('50');
});
