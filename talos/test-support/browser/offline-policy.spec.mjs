import { test, expect } from './fixtures.mjs';

test('offline policy keeps production service workers disabled', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('link[rel="manifest"]')).toHaveCount(1);
    const registrations = await page.evaluate(async () => (
        'serviceWorker' in navigator
            ? (await navigator.serviceWorker.getRegistrations()).length
            : 0
    ));
    expect(registrations).toBe(0);
});
