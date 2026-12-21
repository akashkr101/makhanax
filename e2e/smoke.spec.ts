import { expect, test } from '@playwright/test';

test('homepage renders the primary storefront', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Makhana/i);
  await expect(page.locator('h1').filter({ hasText: 'Snack' })).toBeVisible();
  await expect(page.locator('button.cart-link')).toBeVisible();
});

test('catalog exposes purchasable products', async ({ page }) => {
  await page.goto('/#range');
  await expect(page.locator('#range')).toBeVisible();
  await expect(page.getByRole('button', { name: /Add/i }).first()).toBeVisible();
});

test('cart drawer can be opened and closed', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Cart/i }).first().click();
  await expect(page.getByRole('button', { name: /Close cart/i })).toBeVisible();
  await page.getByRole('button', { name: /Close cart/i }).click();
});
