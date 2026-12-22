import { expect, test } from '@playwright/test';

test('homepage renders the primary storefront', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Makhana/i);
  await expect(page.locator('h1').filter({ hasText: 'Snack' })).toBeVisible();
  await expect(page.locator('button.cart-link')).toBeVisible();
});

test('catalog exposes pack controls and stock availability', async ({ page }) => {
  await page.goto('/#range');
  await expect(page.locator('#range')).toBeVisible();
  const product = page.locator('#range .catalog-card').first();
  await expect(product.getByRole('combobox', { name: 'Choose pack size' })).toBeVisible();
  await expect(product.locator('button[aria-label^="Add "], .sold-out-label')).toBeVisible();
});

test('cart drawer can be opened and closed', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Cart/i }).first().click();
  await expect(page.getByRole('button', { name: /Close cart/i })).toBeVisible();
  await page.getByRole('button', { name: /Close cart/i }).click();
  await expect(page.getByRole('complementary', { name: 'Shopping cart' })).toBeHidden();
});
