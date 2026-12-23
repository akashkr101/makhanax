import { expect, test } from '@playwright/test';

test('homepage renders the primary storefront', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Makhana/i);
  await expect(page.locator('h1').filter({ hasText: 'Snack' })).toBeVisible();
  await expect(page.locator('button.cart-link')).toBeVisible();
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  for (const label of ['Our story', 'The range', 'Contact']) {
    await expect(navigation.getByRole('link', { name: label, exact: true })).toBeInViewport();
  }
});

for (const width of [320, 390, 760]) {
  test(`mobile navigation links work at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    const navigation = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(page.locator('button.cart-link')).toBeVisible();
    for (const [label, target] of [['Our story', 'story'], ['The range', 'range'], ['Contact', 'contact']]) {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
      const link = navigation.getByRole('link', { name: label, exact: true });
      await expect(link).toBeVisible();
      await expect(link).toBeInViewport();
      await link.click();
      await expect(page).toHaveURL(new RegExp(`#${target}$`));
      await expect(page.locator(`#${target}`)).toBeInViewport();
    }
  });
}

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
