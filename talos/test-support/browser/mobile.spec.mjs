import { test, expect, browserUser, expectRankBinderColumns } from './fixtures.mjs';
import { seedContributions } from './services.mjs';
import { expectContributionViewport } from './hub.mjs';

async function attachment(page, testInfo, name) {
    await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

test('TEST-BROWSER-MOBILE-MAP-001 search expands the drawer and Enter preserves the current document', async ({ page }, testInfo) => {
    await page.goto('/');
    const sidebar = page.locator('[data-sidebar-layout="mobile"]');
    // The mobile shell contains a fixed drawer and intentionally has zero
    // height itself. Assert the actual visible controls, not its wrapper box.
    await expect(sidebar).toHaveAttribute('aria-hidden', 'false');
    await expect(page.locator('[data-sidebar-layout="desktop"]')).toHaveCount(0);
    const drawer = sidebar.locator('[data-font-region="drawer"]').first();
    await expect(drawer).toHaveAttribute('data-snap', '0');
    const before = await drawer.boundingBox();
    const search = page.locator('[data-search-input="true"]');
    await expect(search).toBeVisible();
    await search.tap();
    await search.fill('Control Nexus');
    await expect(page.locator('form button').filter({ hasText: 'Control Nexus' })).toHaveCount(1);
    await expect.poll(async () => (await drawer.boundingBox()).height).toBeGreaterThan(before.height + 100);
    const token = await page.evaluate(() => { window.__mobileDocumentToken = Math.random(); return window.__mobileDocumentToken; });
    await search.press('Enter');
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(search).toHaveValue('Control Nexus');
    expect(await page.evaluate(() => window.__mobileDocumentToken)).toBe(token);
    await page.locator('form button').filter({ hasText: 'Control Nexus' }).tap();
    await expect(page.locator('[data-font-region="detail"][data-state="open"]')).toBeVisible();
    const width = await page.evaluate(() => ({ layout: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(width.layout).toBeLessThanOrEqual(width.viewport + 1);
    await attachment(page, testInfo, 'mobile-map-detail');
});

test.describe('Android edge-to-edge', () => {
    test.use({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Mobile Safari/537.36' });

    test('TEST-BROWSER-MOBILE-MAP-008 the map fills the viewport and the drawer clears gesture navigation', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('html')).not.toHaveAttribute('data-safari-map');
        await page.addStyleTag({ content: ':root[data-mobile-map] { --map-safe-bottom: 28px; }' });
        const drawer = page.locator('[data-drawer="panel"]');
        await expect(drawer).toHaveAttribute('data-snap', '0');
        const height = await page.evaluate(() => innerHeight);
        const map = await page.locator('#map').boundingBox();
        expect(map.y).toBeCloseTo(0, 0);
        expect(map.height).toBeCloseTo(height, 0);
        const box = await drawer.boundingBox();
        expect(box.y + box.height).toBeLessThanOrEqual(height - 28);
        await page.setViewportSize({ width: 915, height: 412 });
        await expect.poll(async () => (await drawer.boundingBox()).width).toBeGreaterThan(440);
        const rotated = await drawer.boundingBox();
        expect(rotated.x + rotated.width / 2).toBeCloseTo(915 / 2, 0);
    });
});

test.describe('Mobile Safari with floating toolbars', () => {
    // Exercise the real layout. Playwright does not paint Safari's native bars.
    test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1' });

    test('TEST-BROWSER-MOBILE-MAP-007 landscape centers the drawer and leaves the floor picker usable through rotation', async ({ page }) => {
        await page.setViewportSize({ width: 874, height: 338 });
        await page.goto('/?r=WL&mv=map');
        const drawer = page.locator('[data-drawer="panel"]');
        await expect(drawer).toHaveAttribute('data-snap', '0');
        await drawer.locator('[data-drawer-handle]').tap();
        await expect(drawer).toHaveAttribute('data-snap', '1');
        const panel = await drawer.boundingBox();
        expect(panel.x + panel.width / 2).toBeCloseTo(437, 0);
        expect(panel.width).toBeLessThan(480);
        expect(panel.y).toBeGreaterThan(95);
        expect(panel.height).toBeGreaterThan(200);
        const switches = page.locator('[data-map-left-chrome]');
        await expect(switches).toBeInViewport({ ratio: 1 });
        await page.locator('[data-guide="layer-main-toggle"]').tap();
        const last = page.getByRole('button', { name: 'Layer B4', exact: true });
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 1 });
        await last.tap();
        await page.setViewportSize({ width: 402, height: 660 });
        await expect.poll(async () => (await drawer.boundingBox()).x).toBeLessThan(16);
        await expect(drawer).toHaveAttribute('data-snap', '1');
    });

    test('TEST-BROWSER-MOBILE-MAP-005 Wuling floors scroll above the drawer at both stops', async ({ page }) => {
        await page.setViewportSize({ width: 402, height: 660 });
        await page.goto('/?r=WL&mv=map');
        const drawer = page.locator('[data-drawer="panel"]');
        const layers = page.locator('[data-guide="layer-main-toggle"]');
        const first = page.getByRole('button', { name: 'Layer L6', exact: true });
        const last = page.getByRole('button', { name: 'Layer B4', exact: true });
        const clearance = async () => {
            const box = await last.boundingBox();
            return (await drawer.boundingBox()).y - box.y - box.height;
        };
        await expect(drawer).toHaveAttribute('data-snap', '0');
        await layers.tap();
        await expect(first).toBeInViewport({ ratio: 1 });
        await expect.poll(clearance).toBeGreaterThan(8);
        await drawer.locator('[data-drawer-handle]').tap();
        await expect(drawer).toHaveAttribute('data-snap', '1');
        await layers.tap();
        await expect(page.getByRole('button', { name: 'Layer M', exact: true })).toBeInViewport({ ratio: 1 });
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 1 });
        await expect.poll(clearance).toBeGreaterThan(8);
        await last.tap();
        await expect(drawer).toHaveAttribute('data-snap', '1');
        await first.scrollIntoViewIfNeeded();
        await expect(first).toBeInViewport({ ratio: 1 });
    });

    test('TEST-BROWSER-MOBILE-MAP-006 Home Screen mode clears both safe areas without browser overscroll', async ({ page }) => {
        await page.setViewportSize({ width: 402, height: 874 });
        await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
        await page.goto('/');
        await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute('content', 'black-translucent');
        await expect(page.locator('html')).toHaveAttribute('data-safari-map', 'standalone');
        // Playwright does not provide a physical status bar or home indicator.
        await page.addStyleTag({ content: ':root[data-safari-map] { --map-safe-top: 62px; --map-safe-bottom: 34px; }' });
        const drawer = page.locator('[data-drawer="panel"]');
        const handle = drawer.locator('[data-drawer-handle]');
        await expect(drawer).toHaveAttribute('data-snap', '0');
        const map = await page.locator('#map').boundingBox();
        expect(map.y).toBeCloseTo(0, 0);
        expect(map.height).toBeCloseTo(874, 0);
        const closed = await drawer.boundingBox();
        expect(closed.y + closed.height).toBeLessThanOrEqual(874 - 34);
        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '1');
        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '2');
        const full = await drawer.boundingBox();
        expect(full.y).toBeGreaterThan(62 + 46);
        expect(full.y + full.height).toBeCloseTo(874, 0);
        const list = drawer.locator('[data-sidebar-scroll]');
        await list.evaluate(node => node.scrollTo({ top: node.scrollHeight, behavior: 'instant' }));
        const end = await list.getByRole('button', { name: 'Suggestions' }).boundingBox();
        expect(end.y + end.height).toBeLessThan(874 - 34);
    });

    test('TEST-BROWSER-MOBILE-MAP-002 the map extends past both edges without displacing the controls', async ({ page }) => {
        await page.setViewportSize({ width: 402, height: 660 });
        await page.goto('/?r=VL');
        const map = page.locator('#map');
        const drawer = page.locator('[data-drawer="panel"]');
        const handle = drawer.locator('[data-drawer-handle]');
        await expect(drawer).toHaveAttribute('data-snap', '0');
        const height = await page.evaluate(() => innerHeight);
        const bounds = (locator) => locator.evaluate(node => {
            const { top, bottom } = node.getBoundingClientRect();
            return { top, bottom };
        });
        const frame = await bounds(map);
        expect(frame.top).toBeLessThan(0);
        expect(frame.bottom).toBeCloseTo(height - frame.top, 0);
        expect((await bounds(drawer)).bottom).toBeLessThan(height);
        expect(height - (await bounds(drawer)).bottom).toBeLessThanOrEqual(8);

        // The keyboard can scroll the document while a field is focused.
        const search = drawer.locator('[data-search-input]');
        await search.focus();
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
        await search.blur();
        await expect.poll(() => bounds(map)).toEqual(frame);

        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '1');
        expect((await bounds(drawer)).bottom).toBeLessThan(height);
        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '2');
        expect((await bounds(drawer)).bottom).toBeCloseTo(frame.bottom, 0);
        await expect(page.locator('[data-guide="layer-main-toggle"]')).toBeHidden();
        const scroller = drawer.locator('[data-sidebar-scroll]');
        // Rows paint under Safari's toolbar, but that strip must not accept
        // input. Bring it on screen just for the browser's hit test.
        expect((await bounds(scroller)).bottom).toBeCloseTo(frame.bottom, 0);
        const hits = await drawer.evaluate(node => {
            const list = node.querySelector('[data-sidebar-scroll]');
            const offset = node.getBoundingClientRect().bottom - innerHeight;
            node.style.translate = `0 -${offset}px`;
            const hit = dy => list.contains(document.elementFromPoint(innerWidth / 2, innerHeight - offset + dy));
            const result = [hit(-10), hit(10)];
            node.style.removeProperty('translate');
            return result;
        });
        expect(hits).toEqual([true, false]);
        await scroller.evaluate(node => node.scrollTo({ top: node.scrollHeight, behavior: 'instant' }));
        const footer = scroller.getByRole('link', { name: 'GitHub' });
        await expect.poll(async () => (await bounds(footer)).bottom).toBeLessThanOrEqual(height);
        await expect(scroller.getByRole('button', { name: 'Suggestions' })).toBeInViewport({ ratio: 1 });

        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '0');
        await expect(scroller).toBeHidden();
        await search.tap();
        await expect(search).toBeFocused();
        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '1');
        await expect(scroller).toBeVisible();
        expect(await scroller.evaluate(node => node.scrollTop)).toBe(0);
    });

    test('TEST-BROWSER-MOBILE-MAP-004 folded search keeps its query and reopens on tap', async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 390 });
        await page.goto('/?r=VL');
        const drawer = page.locator('[data-drawer="panel"]');
        const handle = drawer.locator('[data-drawer-handle]');
        const search = drawer.locator('[data-search-input]');
        const results = drawer.locator('form button');
        await search.fill('crate');
        await expect(drawer).toHaveAttribute('data-snap', '1');
        await expect(results.first()).toBeVisible();
        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '2');
        await handle.tap();
        await expect(drawer).toHaveAttribute('data-snap', '0');
        await expect(search).toHaveValue('crate');
        await expect(drawer.getByRole('button').filter({ hasText: /crate/i })).toHaveCount(0);
        await search.tap();
        await expect(drawer).toHaveAttribute('data-snap', '1');
        await results.last().scrollIntoViewIfNeeded();
        await expect(results.last()).toBeInViewport({ ratio: 1 });
        expect(await drawer.evaluate(node => node.scrollTop)).toBe(0);
    });

    test('TEST-BROWSER-MOBILE-MAP-003 account sheets fit each form and keep the last link reachable', async ({ page }) => {
        await page.goto('/');
        await page.locator('[data-guide="headbar"] button').first().tap();
        await page.locator('[data-guide="auth"]').tap();
        const dialog = page.getByRole('dialog').filter({ has: page.locator('#access-email') });
        const terms = dialog.getByRole('link', { name: 'Terms of Service' });
        await expect(terms).toBeInViewport({ ratio: 1 });
        const registerHeight = await dialog.evaluate(node => node.offsetHeight);
        await dialog.getByRole('button', { name: 'Sign in here.' }).tap();
        await expect.poll(() => dialog.evaluate(node => node.offsetHeight)).toBeLessThan(registerHeight);
        await page.setViewportSize({ width: 390, height: 390 });
        await terms.scrollIntoViewIfNeeded();
        await expect(terms).toBeInViewport({ ratio: 1 });
        await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeInViewport({ ratio: 1 });
    });
});

test('TEST-BROWSER-MOBILE-BINDER-001 switching to Rank by touch keeps the drawer expanded and continues the group across two columns', async ({ page }) => {
    await page.addInitScript(() => {
        localStorage.setItem('talos:locale', 'zh-CN');
        localStorage.setItem('ui-prefs', JSON.stringify({ state: { theme: 'dark', sidebarOpen: true, prefsSidebarEnabled: true }, version: 1 }));
    });
    await page.goto('/?r=VL');
    const sidebar = page.locator('[data-sidebar-layout="mobile"]');
    const drawer = sidebar.locator('[data-font-region="drawer"]').first();
    const handle = drawer.getByRole('button', { name: 'Drawer drag handle' });
    await handle.tap();
    await expect(drawer).toHaveAttribute('data-snap', '1');
    await handle.tap();
    await expect(drawer).toHaveAttribute('data-snap', '2');
    const category = sidebar.locator('[data-category="mob"]');
    await category.locator('[data-filter-header]').tap();
    const faction = category.getByRole('radio', { name: '阵营' });
    await faction.tap();
    await expect(faction).toBeChecked();
    await expect(drawer).toHaveAttribute('data-snap', '2');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(category.locator('[data-binder-column]')).toHaveCount(2);
    const rank = category.getByRole('radio', { name: '敌人级别' });
    await rank.tap();
    await expect(rank).toBeChecked();
    await expect(drawer).toHaveAttribute('data-snap', '2');
    await expectRankBinderColumns(category);
});

test('TEST-BROWSER-MOBILE-SIDEBAR-001 cards reflow into full columns when the drawer narrows', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 600, height: 1000 });
    await page.goto('/');
    const sidebar = page.locator('[data-sidebar-layout="mobile"]');
    const drawer = sidebar.locator('[data-font-region="drawer"]').first();
    const handle = drawer.getByRole('button', { name: 'Drawer drag handle', exact: true });
    await handle.tap();
    await expect(drawer).toHaveAttribute('data-snap', '1');
    await handle.tap();
    await expect(drawer).toHaveAttribute('data-snap', '2');
    const category = sidebar.locator('[data-category="collection"]');
    await category.locator('[data-filter-header]').tap();
    const grid = category.locator('[data-sidebar-rows]');
    await expect(grid.locator('[data-mark-selector-item]').first()).toBeVisible();

    const layout = () => grid.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const cards = [...element.querySelectorAll('[data-mark-selector-item]')].map((card) => card.getBoundingClientRect());
        return {
            columns: cards.filter((card) => Math.abs(card.top - cards[0].top) < 1).length,
            fullWidth: cards.length > 0 && cards.every((card) => card.width > 0 && Math.abs(card.width - cards[0].width) < 1 && card.left >= bounds.left - 1 && card.right <= bounds.right + 1),
        };
    });
    await expect.poll(layout).toEqual({ columns: 3, fullWidth: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(layout).toEqual({ columns: 2, fullWidth: true });
    await attachment(page, testInfo, 'mobile-sidebar-narrowed');
    await page.setViewportSize({ width: 600, height: 1000 });
    await expect.poll(layout).toEqual({ columns: 3, fullWidth: true });
});

test('TEST-BROWSER-MOBILE-HEADBAR-001 expanded header opens language modal and returns to the map', async ({ page }, testInfo) => {
    await page.goto('/');
    await expect(page.locator('[data-search-input="true"]')).toBeVisible();
    const header = page.locator('[data-guide="headbar"]');
    await header.locator('button').first().tap();
    await page.getByRole('button', { name: 'Choose language', exact: true }).tap();
    const modal = page.getByRole('dialog', { name: 'language', exact: true });
    await expect(modal).toBeVisible();
    await expect(modal.getByRole('radio', { name: 'English', exact: true })).toHaveAttribute('aria-checked', 'true');
    const box = await modal.boundingBox();
    expect(box.width).toBeLessThanOrEqual(390);
    expect(box.x).toBeGreaterThanOrEqual(0);
    await attachment(page, testInfo, 'mobile-language-modal');
    await modal.getByRole('button', { name: 'Close', exact: true }).tap();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('[data-search-input="true"]')).toBeVisible();
});

test('TEST-BROWSER-MOBILE-INTEL-001 responsive archive cards collect through touch and retain local progress', async ({ page }, testInfo) => {
    await page.goto('/intel/?type=nar_sm1l5m1_1');
    const card = page.locator('[data-intel-archive="nar_sm1l5m1_1"]');
    await expect(card).toBeVisible();
    const id = await card.getAttribute('data-intel-archive');
    await card.tap();
    await expect(card).toHaveAttribute('aria-pressed', 'true');
    await attachment(page, testInfo, 'mobile-intel-collected');
    await page.reload();
    // The app's type-target navigation scrolls to the restored collected bucket;
    // its virtual placeholder may be replaced during that native smooth scroll.
    const restored = page.locator(`article[data-intel-archive="${id}"]`);
    await expect(restored).toBeVisible();
    await expect(restored).toHaveAttribute('aria-pressed', 'true');
    await restored.tap();
    await expect(restored).toHaveAttribute('data-collected', 'false');
    await expect(restored).not.toHaveAttribute('data-collection-transition', 'uncollect');
    const width = await page.evaluate(() => ({ layout: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(width.layout).toBeLessThanOrEqual(width.viewport + 1);
});

test('TEST-BROWSER-MOBILE-HUB-001 content and profile navigation stays usable in a narrow viewport', async ({ page, services }, testInfo) => {
    services.user = { ...browserUser };
    seedContributions(services);
    await page.goto('/me/');
    await expect(page.getByText('Browser reader', { exact: true })).toBeVisible();
    await expectContributionViewport(page);
    await page.locator('nav[aria-label] a[href="/me/profile"]').tap();
    await expect(page).toHaveURL(/\/me\/profile$/);
    await page.getByRole('radio', { name: 'Avatar 2', exact: true }).check();
    await expect.poll(() => services.user.avatar).toBe(2);
    await attachment(page, testInfo, 'mobile-hub-profile');
    await page.locator('nav[aria-label] a[href="/me/content"]').tap();
    await expectContributionViewport(page);
    await attachment(page, testInfo, 'mobile-hub-contributions');
    services.overviewCounts.imageCount = 0;
    services.contributions.set('image:', { items: [], nextCursor: null });
    await page.reload();
    await expect(page.getByText('No contributions yet.', { exact: true })).toBeVisible();
    const width = await page.evaluate(() => ({ layout: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(width.layout).toBeLessThanOrEqual(width.viewport + 1);
});
