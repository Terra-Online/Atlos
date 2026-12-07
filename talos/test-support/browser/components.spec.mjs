import { test, expect } from './fixtures.mjs';

test.beforeEach(async ({ page }) => {
    await page.goto('/test-support/browser/index.html');
    await expect(page.locator('[data-fixture="ready"]')).toBeVisible();
});

async function recordFrames(page) {
    await page.evaluate(() => {
        window.__behaviorTimeline = { active: true, frames: [] };
        const sample = () => {
            const timeline = window.__behaviorTimeline;
            const dialog = document.querySelector('[role="dialog"]');
            if (dialog) {
                const style = getComputedStyle(dialog);
                const rect = dialog.getBoundingClientRect();
                timeline.frames.push({ time: performance.now(), state: dialog.dataset.state, opacity: Number(style.opacity), transform: style.transform, x: rect.x, y: rect.y, width: rect.width, height: rect.height, inert: !!dialog.closest('[inert]') });
            }
            if (timeline.active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    });
}

async function finishFrames(page, testInfo) {
    const frames = await page.evaluate(() => { window.__behaviorTimeline.active = false; return window.__behaviorTimeline.frames; });
    await testInfo.attach('animation-frames', { body: JSON.stringify(frames, null, 2), contentType: 'application/json' });
    return frames;
}

test('TEST-BROWSER-OVERLAY-001 nested Viewer preserves the modal, scroll lock and opener focus', async ({ page }, testInfo) => {
    const firstOpener = page.getByRole('button', { name: 'Open fixture modal', exact: true });
    await firstOpener.focus();
    await page.keyboard.press('Enter');
    const modal = page.getByRole('dialog', { name: 'Fixture modal', exact: true });
    await expect(modal).toHaveCSS('opacity', '1');
    const opener = page.getByRole('button', { name: 'Open nested viewer', exact: true });
    await opener.focus();
    await page.keyboard.press('Enter');
    const first = page.getByRole('dialog', { name: 'First fixture image', exact: true });
    await expect(first).toBeVisible();
    await expect(first).toHaveAttribute('data-state', 'open');
    await expect(first).toHaveCSS('opacity', '1');
    await expect(first.getByRole('img', { name: 'First fixture image', exact: true })).toHaveAttribute('data-loaded', 'true');
    const upvoteIcon = first.getByRole('button', { name: 'Upvote', exact: true }).locator('svg');
    const bottomOffset = await upvoteIcon.evaluate((icon) => {
        const artwork = icon.getBBox();
        const viewBox = icon.viewBox.baseVal;
        return artwork.y + artwork.height - (viewBox.y + viewBox.height);
    });
    expect(bottomOffset).toBeCloseTo(0, 1);
    const next = first.getByRole('button', { name: 'Next image', exact: true });
    await next.focus();
    await page.keyboard.press('ArrowRight');
    const second = page.getByRole('dialog', { name: 'Second fixture image', exact: true });
    await expect(second.getByText('Second author', { exact: true })).toBeVisible();
    const secondImage = second.getByRole('img', { name: 'Second fixture image', exact: true });
    await expect(secondImage).toHaveAttribute('data-loaded', 'true');
    await expect(secondImage).toHaveCSS('opacity', '1');
    await second.getByRole('button', { name: 'Previous image', exact: true }).click();
    await expect(first).toBeVisible();
    await first.getByRole('img', { name: 'First fixture image', exact: true }).click();
    await expect(first).toBeVisible();
    await next.click();
    await expect(second).toBeVisible();
    await testInfo.attach('nested-viewer', { body: await page.screenshot(), contentType: 'image/png' });
    await page.keyboard.press('Escape');
    await expect(second).toHaveCount(0);
    await expect(modal).toBeVisible();
    await expect(page.locator('body')).toHaveCSS('overflow', 'hidden');
    await expect(opener).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(firstOpener).toBeFocused();
    await expect(page.locator('body')).not.toHaveCSS('overflow', 'hidden');
});

test('TEST-BROWSER-MOTION-001 modal entry and interrupted exit keep real transitions and one close callback', async ({ page }, testInfo) => {
    await recordFrames(page);
    await page.getByRole('button', { name: 'Open fixture modal', exact: true }).click();
    const modal = page.getByRole('dialog', { name: 'Fixture modal', exact: true });
    await expect(modal).toHaveCSS('opacity', '1');
    const original = await modal.elementHandle();
    await page.getByRole('button', { name: 'Interrupt modal exit', exact: true }).click();
    await page.waitForFunction(() => window.__behaviorTimeline.frames.some((frame) => frame.inert));
    await expect(modal).toHaveAttribute('data-state', 'open');
    await expect(modal).toHaveCSS('opacity', '1');
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    await expect(page.locator('[data-result="closed"]')).toHaveText('0');
    const frames = await finishFrames(page, testInfo);
    expect(frames.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    expect(frames.some((frame) => frame.inert)).toBe(true);
    expect(frames.every((frame) => frame.width > 0 && frame.height > 0 && Number.isFinite(frame.x))).toBe(true);
    await testInfo.attach('modal-reopened', { body: await page.screenshot(), contentType: 'image/png' });
    await page.getByRole('button', { name: 'Close fixture modal', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('[data-result="closed"]')).toHaveText('1');
});

test('TEST-BROWSER-POPOVER-001 tooltip and context menu use native positioning, keyboard and dismissal', async ({ page }, testInfo) => {
    const trigger = page.getByRole('button', { name: 'Tooltip fixture', exact: true });
    await trigger.hover();
    const tooltip = page.getByRole('tooltip').filter({ hasText: 'Native tooltip content' });
    await expect(tooltip).toBeVisible();
    await expect.poll(async () => { const rect = await tooltip.boundingBox(); return rect.x + rect.width; }).toBeLessThanOrEqual(page.viewportSize().width + 1);
    const bounds = await tooltip.boundingBox();
    await testInfo.attach('tooltip-position', { body: JSON.stringify(await tooltip.evaluate((node) => ({ rect: node.getBoundingClientRect().toJSON(), style: node.getAttribute('style'), viewport: { width: innerWidth, height: innerHeight, visualWidth: visualViewport?.width, scale: visualViewport?.scale }, documentWidth: document.documentElement.scrollWidth, bodyWidth: document.body.scrollWidth })), null, 2), contentType: 'application/json' });
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize().width + 1);
    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    const menuTrigger = page.getByRole('button', { name: 'Context fixture', exact: true });
    await menuTrigger.focus();
    await menuTrigger.click({ button: 'right' });
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Disabled menu action', exact: true })).toBeDisabled();
    await page.keyboard.press('End');
    await expect(page.getByRole('menuitem', { name: 'Last menu action', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(page.getByRole('menuitem', { name: 'First menu action', exact: true })).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-result="action"]')).toHaveText('last');
    await expect(menu).toHaveCount(0);
    // WebKit deliberately blurs buttons during pointer activation. Verify exact
    // opener restoration through a keyboard activation that preserves focus.
    await menuTrigger.focus();
    await page.keyboard.press('Shift+F10');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(menuTrigger).toBeFocused();
});

test('the second row of announcement links scrolls into view in both directions', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Open announcement' }).click();
    const dialog = page.getByRole('dialog');
    const panel = dialog.getByRole('tabpanel');
    const first = dialog.getByRole('link', { name: /Discord$/ });
    const second = dialog.getByRole('link', { name: /Bluesky$/ });
    await expect(first).toBeInViewport({ ratio: 0.99 });
    await expect(second).not.toBeInViewport({ ratio: 0.03 });
    const rowHeight = (await first.boundingBox()).height;
    const scrollFromEnd = (distance) => panel.evaluate((el, px) => {
        el.scrollTo({ top: el.scrollHeight - el.clientHeight - px, behavior: 'instant' });
    }, distance);
    for (const fraction of [0.5, 1, 0.5, 0]) {
        await scrollFromEnd(rowHeight * (1 - fraction));
        await expect(first).toBeInViewport({ ratio: 0.99 });
        if (fraction > 0) await expect(second).toBeInViewport({ ratio: fraction - 0.03 });
        if (fraction < 1) await expect(second).not.toBeInViewport({ ratio: fraction + 0.03 });
    }

    await dialog.getByRole('tab', { name: 'Short release' }).click();
    await expect(second).toBeInViewport({ ratio: 0.99 });
    expect(await panel.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    await dialog.getByRole('tab', { name: 'Long release' }).click();
    expect(await panel.evaluate((el) => el.scrollTop)).toBe(0);
    await expect(second).not.toBeInViewport({ ratio: 0.03 });
    await first.press('Tab');
    await second.focus();
    await expect(second).toBeFocused();
    await expect(second).toBeInViewport({ ratio: 0.99 });
    await dialog.getByRole('tab', { name: 'Long release' }).focus();
    await page.setViewportSize({ width: 768, height: 844 });
    await expect(second).toBeInViewport({ ratio: 0.99 });
    expect(Math.abs((await first.boundingBox()).y - (await second.boundingBox()).y)).toBeLessThan(1);
});

test('TEST-BROWSER-LAYOUT-001 ResizeObserver keeps tab geometry and scroll masks in sync', async ({ page }, testInfo) => {
    const tabs = page.locator('[data-fixture="tabs"]');
    await tabs.getByRole('tab', { name: 'Second longer tab', exact: true }).click();
    const delta = () => tabs.getByRole('tablist').evaluate((bar) => {
        const selected = bar.querySelector('[aria-selected="true"]');
        const indicator = bar.querySelector('[data-tab-indicator]').getBoundingClientRect();
        const rect = selected.getBoundingClientRect();
        return Math.abs(indicator.x + indicator.width / 2 - (rect.x + rect.width / 2));
    });
    await expect.poll(delta).toBeLessThan(1);
    await page.getByRole('button', { name: 'Resize tab fixture', exact: true }).click();
    await expect.poll(delta).toBeLessThan(1);
    await expect(tabs.getByRole('tab', { name: 'Disabled tab', exact: true })).toBeDisabled();
    const feed = page.locator('[data-fixture="feed"]').getByRole('tabpanel');
    await feed.scrollIntoViewIfNeeded();
    const bottomFade = () => feed.evaluate((node) => parseFloat(node.style.getPropertyValue('--scroll-fade-bottom')) || 0);
    expect(await bottomFade()).toBe(0);
    await feed.getByRole('button', { name: 'Toggle feed content', exact: true }).click();
    expect(await feed.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    await expect.poll(bottomFade).toBeGreaterThan(0);
    await feed.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await expect.poll(bottomFade).toBe(0);
    await page.getByRole('button', { name: 'Reset feed fixture', exact: true }).click();
    await expect.poll(() => feed.evaluate((node) => node.scrollTop)).toBe(0);
    await expect.poll(bottomFade).toBeGreaterThan(0);
    await feed.getByRole('button', { name: 'Toggle feed content', exact: true }).click();
    await expect.poll(bottomFade).toBe(0);
    await testInfo.attach('real-layout', { body: await page.screenshot(), contentType: 'image/png' });
});

test('TEST-BROWSER-BINDING-001 device verification help opens by touch or hover with a compact centered error', async ({ page, services, isMobile }, testInfo) => {
    services.handle('POST', '/binding/v1/endfield/exchange-token', () => ({
        status: 400, body: { message: '需要进行设备验证' },
    }));
    await page.getByRole('button', { name: 'Open binding form', exact: true }).click();
    const modal = page.getByRole('dialog', { name: 'Binding Account', exact: true });
    await modal.getByRole('tab').first().click();
    await modal.getByRole('textbox').fill('{"code":0,"data":{"content":"fixture-token"}}');
    await modal.getByRole('button', { name: 'Bind and enable location sync', exact: true }).click();
    const help = modal.getByText('如何解决？', { exact: true });
    const tooltip = page.getByRole('tooltip').filter({ hasText: '新设备登录身份验证' });
    if (isMobile) {
        await help.tap();
        await expect(tooltip).toBeVisible();
        await help.tap();
        await expect(tooltip).toBeHidden();
        await help.tap();
    } else {
        await help.hover();
    }
    await expect(tooltip).toBeVisible();
    const bounds = await tooltip.boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(page.viewportSize().width);
    const layout = await help.evaluate((node) => {
        const error = node.closest('[aria-live]').getBoundingClientRect();
        const form = node.closest('[aria-live]').parentElement;
        const field = form.querySelector('textarea').getBoundingClientRect();
        const footer = form.lastElementChild.getBoundingClientRect();
        const rect = form.getBoundingClientRect();
        return { center: Math.abs(error.x + error.width / 2 - rect.x - rect.width / 2), before: error.y - field.bottom, after: footer.y - error.bottom };
    });
    expect(layout.center).toBeLessThan(1);
    expect(layout.before).toBeLessThanOrEqual(24);
    expect(layout.after).toBeLessThanOrEqual(24);
    await testInfo.attach('binding-device-help', { body: await page.screenshot(), contentType: 'image/png' });
    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    await expect(modal).toBeVisible();
});

test('TEST-BROWSER-ACTIONBAR-001 selection actions preserve editor focus and release their native layer', async ({ page }) => {
    const editor = page.getByRole('textbox', { name: 'Floating editor', exact: true });
    await editor.focus();
    const action = page.getByRole('button', { name: 'Format fixture text', exact: true });
    await expect(action).toBeVisible();
    await action.click();
    await expect(page.locator('[data-result="action"]')).toHaveText('format');
    await expect(editor).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(action).toBeHidden();
    await expect(editor).toBeFocused();
});

test('TEST-BROWSER-ACTIONBAR-002 card actions stay usable across hover and touch', async ({ page, isMobile }) => {
    const card = page.getByRole('article', { name: 'Action card fixture' });
    const toolbar = page.getByRole('toolbar', { name: 'Fixture card actions' });
    await expect(toolbar).toBeHidden();
    if (isMobile) await card.tap();
    else await card.hover();
    await expect(toolbar).toBeVisible();
    const action = toolbar.getByRole('button', { name: 'Reply to fixture card' });
    if (isMobile) await action.tap();
    else await action.click();
    await expect(page.locator('[data-result="action"]')).toHaveText('reply');
    const outside = page.getByRole('button', { name: 'Reset feed fixture' });
    if (isMobile) await outside.tap();
    else await outside.click();
    await expect(toolbar).toBeHidden();
});
