import { contributionRoute } from './hub.mjs';
import { test, expect, browserUser, deferred, expectRankBinderColumns } from './fixtures.mjs';
import { contribution } from './services.mjs';

const commentsPath = process.env.VITE_UGC_READS === '1' ? '/ugc/v1/comments' : '/uploads/v1/comments';

async function mainReady(page) {
    await page.goto('/');
    await expect(page.locator('[data-sidebar-layout="desktop"]')).toBeVisible();
    await expect(page.locator('[data-search-input="true"]')).toBeVisible();
}

test('TEST-BROWSER-MAIN-FOOTER-001 the narrow sidebar keeps social links above both footer actions', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('talos:locale', 'ja-JP'));
    await mainReady(page);

    const sidebar = page.locator('[data-sidebar-layout="desktop"]');
    const discord = sidebar.getByRole('link', { name: 'Discord', exact: true });
    const actions = sidebar.getByRole('button', { name: 'ご提案', exact: true }).locator('..');
    const footer = actions.locator('..');
    const socialDivider = footer.locator(':scope > span');
    const actionDivider = actions.locator(':scope > span');
    const drawer = sidebar.locator('[data-drawer="tools"]');

    await expect(footer).toHaveCSS('flex-direction', 'row');
    await expect(socialDivider).toBeVisible();
    await page.locator('.app').evaluate((element) => element.style.setProperty('--sidebar-width', '300px'));
    await expect(footer).toHaveCSS('flex-direction', 'column');
    await expect(socialDivider).toBeHidden();
    await expect(actionDivider).toBeVisible();

    await discord.hover();
    await expect.poll(() => discord.evaluate((element) => getComputedStyle(element, '::after').maxWidth))
        .toBe('49px');
    await expect.poll(async () => {
        const [icon, row, bar, tools] = await Promise.all([
            discord.boundingBox(), actions.boundingBox(), footer.boundingBox(), drawer.boundingBox(),
        ]);
        return Boolean(icon && row && bar && tools
            && icon.y + icon.height <= row.y + 1
            && row.x >= bar.x && row.x + row.width <= bar.x + bar.width
            && tools.y + tools.height <= bar.y + 1);
    }).toBe(true);

    await actions.getByRole('button', { name: 'ご提案', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'ご提案', exact: true })).toBeVisible();
});

async function shot(page, testInfo, name) {
    await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function pointState(page) {
    return page.evaluate(async () => {
        // Reuse Vite's already loaded URL, including its HMR version. Importing
        // the unversioned URL would instantiate a second store during dev.
        const loaded = (path) => {
            const entry = performance.getEntriesByType('resource').findLast((resource) => new URL(resource.name).pathname === path);
            if (!entry) throw new Error(`App module was not loaded: ${path}`);
            return entry.name;
        };
        const { useMarkerStore } = await import(loaded('/src/store/marker.ts'));
        const { default: useRegion } = await import(loaded('/src/store/region.ts'));
        const state = useMarkerStore.getState();
        return { query: state.searchString, filters: state.filter, point: state.currentActivePoint?.id, region: useRegion.getState().currentRegionKey };
    });
}

for (const width of [500, 320]) {
    test(`TEST-BROWSER-MAIN-BINDER-001 Rank keeps the continuation below the shorter groups in a ${width}px sidebar`, async ({ page }) => {
        await page.addInitScript(width => {
            localStorage.setItem('ui-prefs', JSON.stringify({ state: { sidebarOpen: true, sidebarWidthV2: width, prefsSidebarEnabled: true }, version: 1 }));
        }, width);
        await page.goto('/?r=VL');
        const sidebar = page.locator('[data-sidebar-layout="desktop"]');
        await expect(sidebar).toHaveCSS('width', `${width}px`);
        const category = sidebar.locator('[data-category="mob"]');
        await category.locator('[data-filter-header]').click();
        const drops = category.getByRole('radio', { name: 'Drops', exact: true });
        await expect(drops).toBeChecked();
        const filterBefore = (await pointState(page)).filters;
        await category.getByRole('radio', { name: 'Rank', exact: true }).check();
        await expectRankBinderColumns(category);
        expect((await pointState(page)).filters).toEqual(filterBefore);
        await drops.check();
        expect((await pointState(page)).filters).toEqual(filterBefore);
    });
}

test('TEST-BROWSER-MAIN-BINDER-002 narrowing the sidebar keeps both Binder columns and all sort tabs reachable', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 650 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.addInitScript(() => {
        localStorage.setItem('ui-prefs', JSON.stringify({ state: {
            sidebarOpen: true, sidebarWidthV2: 500, prefsSidebarEnabled: true,
            markFilterExpanded: { mob: true, archives: true },
        }, version: 1 }));
    });
    await page.goto('/?r=WL');
    const category = page.locator('[data-sidebar-layout="desktop"] [data-category="mob"]');
    const drops = category.getByRole('radio', { name: 'Drops', exact: true });
    const faction = category.getByRole('radio', { name: 'Faction', exact: true });
    await expect(drops).toBeChecked();
    await expect(faction).not.toBeChecked();
    const layout = () => category.evaluate(element => {
        const card = element.getBoundingClientRect();
        const tabs = element.querySelector('[role="radiogroup"]');
        const columns = [...element.querySelectorAll('[data-binder-column]')];
        const tab = tabs.querySelector('label');
        const groupHeader = element.querySelector('[data-binder-keys]');
        return {
            columns: columns.length,
            fits: [tabs, ...columns].every(node => {
                const rect = node.getBoundingClientRect();
                return rect.width > 0 && rect.left >= card.left - 1 && rect.right <= card.right + 1;
            }),
            tabWidth: tab.getBoundingClientRect().width,
            padding: parseFloat(getComputedStyle(tab).paddingInlineStart),
            stackedHeader: getComputedStyle(groupHeader).gridTemplateAreas.includes('"icon stat"'),
        };
    });
    const wide = await layout();
    await page.locator('.app').evaluate(element => element.style.setProperty('--sidebar-width', '300px'));
    const narrow = await layout();
    expect(wide.stackedHeader).toBe(false);
    expect(wide.tabWidth).toBeCloseTo(99, 1);
    expect(narrow).toMatchObject({ columns: 2, fits: true, stackedHeader: true });
    expect(narrow.tabWidth).toBeLessThan(wide.tabWidth);
    expect(narrow.padding).toBeLessThan(wide.padding);
    const factionLabel = faction.locator('..').locator('span');
    await expect(drops.locator('..').locator('span')).toHaveCSS('color', 'rgb(32, 32, 32)');
    await expect(factionLabel).toHaveCSS('color', 'rgb(102, 102, 102)');
    await expect(factionLabel).toHaveCSS('font-family', /HMSans_EN/);
    await expect(factionLabel).toHaveCSS('font-weight', '500');
    await expect(factionLabel).toHaveCSS('white-space', 'nowrap');
    await expect(factionLabel).toHaveCSS('text-overflow', 'ellipsis');

    const investigation = page.locator('[data-category="archives"]')
        .getByRole('radio', { name: 'Investigation', exact: true }).locator('..').locator('span');
    await expect(investigation).toHaveCSS('font-size', '12.6px');
    expect(await investigation.evaluate(async label => {
        await document.fonts.ready;
        return label.scrollWidth <= label.clientWidth;
    })).toBe(true);

    const investigationTab = investigation.locator('..');
    await investigationTab.evaluate(el => {
        // Keep the hover point clear of the floating tools drawer.
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        el.addEventListener('transitionrun', event => {
            if (event.target !== el && event.propertyName === 'color') el.dataset.hoverInkTransition = 'true';
        });
    });
    await investigationTab.hover();
    await expect(investigationTab).toHaveAttribute('data-hover-ink-transition', 'true');
    await expect(investigationTab).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(investigation).toHaveCSS('font-weight', '700');

    await faction.check();
    await expect(faction).toBeChecked();
    await expect(category.locator('[data-binder-id^="faction:"]').first()).toBeAttached();
    await expect(category.locator('[data-binder-id^="drop:"]')).toHaveCount(0);
    expect(await layout()).toMatchObject({ columns: 2, fits: true });

    await page.getByRole('button', { name: 'Choose language', exact: true }).click();
    const language = page.getByRole('dialog', { name: 'language', exact: true });
    await language.getByRole('radio', { name: 'Japanese', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja-JP');
    await page.keyboard.press('Escape');
    await expect(language).toHaveCount(0);
    const japaneseTab = category.getByRole('radio', { name: '陣営', exact: true }).locator('..');
    const japaneseLabel = japaneseTab.locator('span');
    await expect.poll(() => japaneseLabel.evaluate(label => {
        const style = getComputedStyle(label);
        const family = style.getPropertyValue('--font-m').trim().replace(/"/g, '');
        const stack = style.fontFamily.split(',').map(name => name.trim().replace(/"/g, ''));
        return stack.includes(family) && [...document.fonts].some(face =>
            face.family === family && face.status === 'loaded') ? family : '';
    })).toMatch(/^OEM-.+-JP-m$/);
    await expect(japaneseLabel).not.toHaveCSS('font-family', /OEM-pending-m|UD_ShinGO Medium/);
    await expect(japaneseLabel).toHaveCSS('transition-property', 'color');
    await expect(japaneseLabel).toHaveCSS('font-weight', '500');

    await japaneseTab.evaluate(tab => {
        tab.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const label = tab.querySelector('span');
        const transitions = [];
        label.addEventListener('transitionrun', event => {
            transitions.push(event.propertyName);
        });
        label.addEventListener('transitionend', event => {
            if (event.propertyName === 'color') label.dataset.hoverTransitions = transitions.join(',');
        });
    });
    await japaneseTab.hover();
    await expect(japaneseLabel).toHaveAttribute('data-hover-transitions', 'color');
    await expect(japaneseLabel).toHaveCSS('font-weight', '500');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(japaneseLabel).toHaveCSS('transition-property', 'none');
});

test('TEST-BROWSER-MAIN-SEARCH-001 Enter retains the document, query, filters and active point', async ({ page }, testInfo) => {
    await mainReady(page);
    const search = page.locator('[data-search-input="true"]');
    await search.fill('Control Nexus');
    const result = page.locator('form button').filter({ hasText: 'Control Nexus' });
    await expect(result).toHaveCount(1);
    // WebKit's automatic click scrolling can honor the app's global smooth
    // behavior and move nested scroll containers after pointer coordinates are
    // chosen. Finish that native scroll chain before the real pointer click.
    await result.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
    await result.click();
    await expect.poll(async () => (await pointState(page)).point).toBe('9800000003');
    await expect(page.locator('[data-font-region="detail"][data-state="open"]')).toBeVisible();
    const before = await pointState(page);
    const documentToken = await page.evaluate(() => { window.__behaviorDocumentToken = Math.random(); return window.__behaviorDocumentToken; });
    let documentNavigations = 0;
    page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) documentNavigations += 1; });
    await search.press('Enter');
    // The next animation frame is beyond the native form submit default action.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect(await pointState(page)).toEqual(before);
    expect(await page.evaluate(() => window.__behaviorDocumentToken)).toBe(documentToken);
    expect(documentNavigations).toBe(0);
    expect(before.filters).toContain('control_nexus');
    await shot(page, testInfo, 'main-search-detail-after-enter');
});

test('TEST-BROWSER-MAIN-SETTINGS-001 theme persists and the language modal commits the selected locale', async ({ page }, testInfo) => {
    await mainReady(page);
    const preferences = page.getByRole('button', { name: 'Preferences', exact: true });
    // Focus restoration needs an actually focused opener at registration.
    // WebKit's native mouse default action does not focus a clicked button.
    await preferences.focus();
    await preferences.press('Enter');
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(settings).toBeVisible();
    await settings.locator('button[data-pref="dark"]').click();
    await expect(settings.locator('button[data-pref="dark"]')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('ui-prefs')).state.theme)).toBe('dark');
    await shot(page, testInfo, 'settings-dark');
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect(preferences).toBeFocused();
    await page.getByRole('button', { name: 'Choose language', exact: true }).click();
    const language = page.getByRole('dialog', { name: 'language', exact: true });
    await expect(language).toBeVisible();
    await expect(language.getByRole('radio', { name: 'English', exact: true })).toHaveAttribute('aria-checked', 'true');
    await language.getByRole('radio', { name: 'Japanese', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja-JP');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('talos:locale'))).toBe('ja-JP');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('[data-search-input="true"]')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja-JP');
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('ui-prefs')).state.theme)).toBe('dark');
});

async function openComments(page, markerId) {
    await page.route((url) => url.port === '5176' && url.pathname.startsWith('/oem/'), (route) =>
        route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' }, body: '{}' }),
    );
    await page.goto('/?r=VL&p=' + markerId);
    const detail = page.locator('[data-font-region="detail"][data-state="open"]');
    await detail.locator('button[data-tab="comments"]').click();
    return detail;
}

test('TEST-BROWSER-MAIN-COMMENTS-001 composer grows smoothly and the reply line fits the active font', async ({ page, services }) => {
    const markerId = '9800000003';
    services.user = { ...browserUser };
    services.handle('POST', '/uploads/v1/comments/translations', () => ({ status: 200, body: { items: [] } }));
    services.handle('GET', commentsPath, () => ({ status: 200, body: { items: [{
        type: 'comment', id: 'reply-fixture', snapshotId: 'reply-fixture', markerId,
        parentId: null, depth: 0,
        content: '由于无休止的学业负担、脑力劳动和生理疲劳，他精疲力尽，决定停下来休息一会儿。',
        author: { nickname: '本地测试', publicUid: 'reply-author' },
        status: 'active', createdAt: '2026-10-27T00:00:00Z', score: 0, replyCount: 0, replies: [],
    }] } }));
    await page.addInitScript(() => localStorage.setItem('talos:locale', 'zh-CN'));
    const detail = await openComments(page, markerId);
    const bar = detail.locator('[data-comment-input="true"]');
    const editor = bar.locator('[contenteditable="true"]');
    await expect(editor).toBeVisible();
    await page.evaluate(() => document.fonts.ready);

    const measure = async (value) => {
        await bar.evaluate((element) => {
            const start = performance.now();
            const frames = [element.getBoundingClientRect().height];
            window.__commentHeightFrames = new Promise((resolve) => {
                const sample = () => {
                    frames.push(element.getBoundingClientRect().height);
                    if (performance.now() - start < 420) requestAnimationFrame(sample);
                    else resolve(frames);
                };
                requestAnimationFrame(sample);
            });
        });
        await editor.fill(value);
        const frames = await page.evaluate(() => window.__commentHeightFrames);
        const first = frames[0], last = frames.at(-1);
        const lower = Math.min(first, last), upper = Math.max(first, last);
        expect(frames.some((height) => height > lower + 1 && height < upper - 1)).toBe(true);
        return last - first;
    };
    expect(await measure('第一行测试。\n第二行测试。\n第三行测试。')).toBeGreaterThan(16);
    expect(await measure('')).toBeLessThan(-16);

    await detail.locator('[data-comment-list] [data-comment-id="reply-fixture"] article').hover();
    await page.getByRole('button', { name: '回复帖文', exact: true }).click();
    const quote = bar.locator('[class*="commentReplyQuoteShell"]');
    await expect(quote).toHaveAttribute('data-visible', 'true');
    await expect(quote).toHaveCSS('font-weight', '400');
    await expect.poll(() => quote.evaluate((element) =>
        element.firstElementChild.scrollHeight - element.getBoundingClientRect().height,
    )).toBeLessThanOrEqual(0.5);
    await editor.press('Backspace');
    await expect(bar).toHaveAttribute('data-replying', 'false');
    await expect.poll(() => quote.evaluate((element) => element.getBoundingClientRect().height)).toBe(0);
});

test('TEST-BROWSER-MAIN-COMMENTS-002 reopening a reply branch grows detail until its viewport limit', async ({ page, services }) => {
    const markerId = '9800000003';
    const root = {
        type: 'comment', id: 'root', snapshotId: 'root', markerId,
        author: { nickname: 'Lumen', publicUid: 'author' }, content: 'Where is the entrance?',
        status: 'active', createdAt: '2026-10-27T00:00:00Z', score: 1, depth: 0, parentId: null,
    };
    const replies = ['Under the bridge.', 'Take the north path.', 'Thank you!'].map((content, i) => ({
        ...root, content, id: 'reply-' + i, snapshotId: 'reply-' + i, parentId: root.id, depth: 1,
        author: { nickname: 'SolarLaziers', publicUid: 'visitor', role: 'p', avatar: 22 }, replies: [], replyCount: 0,
    }));
    services.handle('GET', commentsPath, () => ({
        body: { items: [{ ...root, replies, replyCount: replies.length }] },
    }));
    services.handle('POST', '/uploads/v1/comments/translations', () => ({ body: { items: [] } }));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const detail = await openComments(page, markerId);
    const list = detail.locator('[data-comment-list]');
    const last = list.locator('[data-comment-id="reply-2"]');
    const height = () => detail.evaluate(el => el.getBoundingClientRect().height);
    const overflow = () => list.evaluate(el => el.scrollHeight - el.clientHeight);
    await expect(last).toBeVisible();
    await expect(detail.locator('[contenteditable="true"]')).toBeVisible();
    await expect.poll(() => detail.evaluate(el => el.getAnimations().length)).toBe(0);
    await detail.evaluate(panel => {
        const composer = panel.querySelector('[data-comment-input]');
        const gaps = [];
        const positions = [];
        const observer = new ResizeObserver(() => {
            gaps.push(panel.getBoundingClientRect().bottom - composer.getBoundingClientRect().bottom);
            const author = panel.querySelector('button[aria-expanded] bdi');
            if (author) positions.push(author.getBoundingClientRect().left);
        });
        observer.observe(panel);
        window.finishBranchMotion = () => {
            observer.disconnect();
            return { gaps, positions };
        };
    });
    await list.getByRole('button', { name: 'Collapse', exact: true }).click();
    await expect(last).toHaveCount(0);
    await expect.poll(() => detail.evaluate(el => el.getAnimations().length)).toBe(0);
    const collapsed = await height();
    await list.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(last).toBeVisible();
    await expect.poll(height).toBeGreaterThan(collapsed + 80);
    await expect.poll(overflow).toBeLessThanOrEqual(1);
    const { gaps, positions } = await page.evaluate(() => window.finishBranchMotion());
    expect(new Set(positions).size).toBeGreaterThan(2);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1280, height: 475 });
    await expect.poll(height).toBeLessThanOrEqual(381);
    await expect.poll(overflow).toBeGreaterThan(0);
});

test('TEST-BROWSER-INTEL-THEME-001 the headbar theme icon rotates in both directions', async ({ page }) => {
    await page.goto('/intel/');
    const root = page.locator('html');
    const button = page.locator('button[data-guide="dark-mode"]');
    await expect(root).toHaveAttribute('data-theme', 'light');
    await button.locator(':scope > div').evaluate((icon) => {
        window.__intelThemeRotations = [];
        for (const type of ['transitionrun', 'transitionend']) {
            icon.addEventListener(type, (event) => {
                if (event.target === icon && event.propertyName === 'transform') {
                    window.__intelThemeRotations.push(`${document.documentElement.dataset.theme}:${type}`);
                }
            });
        }
    });

    const events = [];
    for (const theme of ['dark', 'light']) {
        await button.click();
        await expect(root).toHaveAttribute('data-theme', theme);
        events.push(`${theme}:transitionrun`, `${theme}:transitionend`);
        await expect.poll(() => page.evaluate(() => window.__intelThemeRotations)).toEqual(events);
    }
});

test('TEST-BROWSER-INTEL-THEME-002 the glass tint transitions in both directions', async ({ page }) => {
    await page.addInitScript(() => {
        if (location.origin === 'null') return;
        const prefs = JSON.parse(localStorage.getItem('ui-prefs') || '{"state":{},"version":1}');
        Object.assign(prefs.state, { theme: 'light', prefsPerformanceModeEnabled: false });
        localStorage.setItem('ui-prefs', JSON.stringify(prefs));
    });
    await page.goto('/intel/');
    const root = page.locator('html');
    const glass = page.locator('[class*="glassMaterial"]').filter({ has: page.locator('button[data-guide="dark-mode"]') });
    const button = glass.locator('button[data-guide="dark-mode"]');
    await expect(root).toHaveAttribute('data-theme', 'light');
    await glass.evaluate((element) => {
        window.__intelGlassTints = [];
        for (const type of ['transitionrun', 'transitionend']) {
            element.addEventListener(type, (event) => {
                if (event.target === element && event.propertyName === 'background-color') {
                    window.__intelGlassTints.push(`${document.documentElement.dataset.theme}:${type}`);
                }
            });
        }
    });

    const events = [];
    for (const theme of ['dark', 'light']) {
        await button.click();
        await expect(root).toHaveAttribute('data-theme', theme);
        events.push(`${theme}:transitionrun`, `${theme}:transitionend`);
        await expect.poll(() => page.evaluate(() => window.__intelGlassTints)).toEqual(events);
        await expect(root).not.toHaveAttribute('data-theme-switching');
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(glass).toHaveCSS('transition-property', 'none');
});

test('TEST-BROWSER-INTEL-MOTION-001 category/search and collect reversal finish with native animation events', async ({ page }, testInfo) => {
    await page.goto('/intel/');
    await expect(page.locator('[data-intel-archive]').first()).toBeVisible();
    const paper = page.locator('[data-intel-category="paper"]');
    await paper.click();
    await expect(paper).toHaveAttribute('aria-pressed', 'true');
    const search = page.getByPlaceholder('Search intels');
    await search.fill('there-is-no-such-intel-9fdf');
    await expect(page.getByRole('status').filter({ hasText: 'No matching intel' })).toBeVisible();
    await search.fill('');
    const card = page.locator('[data-intel-archive]').first();
    await expect(card).toBeVisible();
    const id = await card.getAttribute('data-intel-archive');
    const target = page.locator(`[data-intel-archive="${id}"]`);
    await target.evaluate((element) => {
        window.__intelAnimationTimeline = [];
        for (const type of ['animationstart', 'animationend', 'animationcancel']) element.addEventListener(type, (event) => {
            window.__intelAnimationTimeline.push({ type, animationName: event.animationName, time: performance.now(), collected: element.dataset.collected });
        });
    });
    await target.click();
    await expect(target).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => window.__intelAnimationTimeline.some((event) => event.type === 'animationend' && !event.animationName.endsWith('Reverse')))).toBe(true);
    await target.press('Space');
    await expect(target).toHaveAttribute('data-collected', 'false');
    await expect.poll(() => page.evaluate(() => window.__intelAnimationTimeline.some((event) => event.type === 'animationstart' && event.animationName.includes('Reverse')))).toBe(true);
    await expect(target).not.toHaveAttribute('data-collection-transition', 'uncollect');
    const timeline = await page.evaluate(() => window.__intelAnimationTimeline);
    expect(timeline.some((event) => event.type === 'animationend' && event.animationName.includes('Reverse'))).toBe(true);
    await testInfo.attach('intel-native-animation-events', { body: JSON.stringify(timeline, null, 2), contentType: 'application/json' });
    await shot(page, testInfo, 'intel-reverse-complete');
});

test('TEST-BROWSER-INTEL-LAYOUT-001 details animate measured cards and virtualization restores the expanded height', async ({ page }, testInfo) => {
    await page.goto('/intel/');
    const card = page.locator('article[data-intel-archive]').first();
    await expect(card).toBeVisible();
    const id = await card.getAttribute('data-intel-archive');
    // New and uncollected buckets can render the same archive. Track this instance.
    const section = await card.evaluate((element) => element.closest('section').getAttribute('aria-labelledby'));
    const cardSelector = `section[aria-labelledby="${section}"] article[data-intel-archive="${id}"]`;
    const placeholderSelector = `section[aria-labelledby="${section}"] [data-intel-archive="${id}"]`;
    const shell = card.locator('..');
    await expect(shell).toHaveAttribute('data-motion-ready', 'true');
    await expect(shell).toHaveAttribute('data-motion-nearby', 'true');
    const handle = page.locator('.intelBottomTools').getByRole('button', { name: 'Drawer drag handle' });
    const handleBox = await handle.boundingBox();
    const handleX = handleBox.x + handleBox.width / 2;
    const handleY = handleBox.y + handleBox.height / 2;
    await page.mouse.move(handleX, handleY);
    await page.mouse.down();
    // Release in the middle range that previously had no snap target.
    await page.mouse.move(handleX, handleY - 38, { steps: 10 });
    await page.mouse.up();
    await expect(page.locator('.intelBottomTools [data-drawer="tools"]')).toHaveAttribute('data-snap', '1');
    const expand = page.getByRole('button', { name: 'Show Details', exact: true });
    await expect(expand).toBeVisible();
    // Opening the tools drawer can overlap font commits and card measurement.
    // Start the motion baseline only after all visible cards remain measured
    // and geometrically stable across twelve natural browser frames.
    await expect.poll(() => page.locator('.intelContent').evaluate((content) => new Promise((done) => {
        let count = 0;
        let stable = true;
        let previous;
        const sample = () => {
            const viewport = content.getBoundingClientRect();
            const visible = [...content.querySelectorAll('article[data-intel-archive]')].flatMap((element) => {
                const rect = element.getBoundingClientRect();
                if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) return [];
                const shell = element.parentElement;
                if (shell.dataset.measuring === 'true' || shell.dataset.layoutSync === 'true' || rect.width <= 0 || rect.height <= 0) stable = false;
                return [{ id: element.dataset.intelArchive, x: rect.x, y: rect.y, width: rect.width, height: rect.height }];
            });
            if (!visible.length || (previous && (visible.length !== previous.length || visible.some((rect, index) => rect.id !== previous[index].id || ['x', 'y', 'width', 'height'].some((key) => Math.abs(rect[key] - previous[index][key]) > 0.5))))) stable = false;
            previous = visible;
            if (++count < 12) requestAnimationFrame(sample);
            else done(stable);
        };
        requestAnimationFrame(sample);
    }))).toBe(true);
    const collapsed = (await card.boundingBox()).height;
    await card.evaluate((element) => {
        window.__intelLayoutTimeline = { active: true, frames: [], events: [] };
        for (const type of ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel']) element.parentElement.addEventListener(type, (event) => {
            window.__intelLayoutTimeline.events.push({ time: performance.now(), type, property: event.propertyName, elapsed: event.elapsedTime });
        });
        const sample = () => {
            const timeline = window.__intelLayoutTimeline;
            timeline.frames.push({ time: performance.now(), height: element.getBoundingClientRect().height, measuring: element.parentElement.dataset.measuring, expanded: document.querySelector('[data-app="intel"]').dataset.cardsExpanded });
            if (timeline.active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    });
    await expand.click();
    await expect(page.locator('[data-app="intel"]')).toHaveAttribute('data-cards-expanded', 'true');
    await expect.poll(async () => (await card.boundingBox()).height).toBeGreaterThan(collapsed + 10);
    await expect.poll(() => card.evaluate((element) => element.getAnimations({ subtree: true }).filter((animation) => animation.playState === 'running').length)).toBe(0);
    const expanded = (await card.boundingBox()).height;
    const timeline = await page.evaluate(() => { window.__intelLayoutTimeline.active = false; return window.__intelLayoutTimeline; });
    const { frames } = timeline;
    const maxFrameGap = Math.max(...frames.slice(1).map((frame, index) => frame.time - frames[index].time));
    await testInfo.attach('intel-expansion-frames', { body: JSON.stringify({ collapsed, expanded, frames, events: timeline.events, maxFrameGap }, null, 2), contentType: 'application/json' });
    expect(frames.some((frame) => frame.height > collapsed + 1 && frame.height < expanded - 1)).toBe(true);
    const content = page.locator('.intelContent');
    await content.evaluate((element, selector) => {
        window.__intelScrollTimeline = { active: true, frames: [] };
        const sample = () => {
            const timeline = window.__intelScrollTimeline;
            const target = element.querySelector(selector);
            timeline.frames.push({ time: performance.now(), top: element.scrollTop, height: element.scrollHeight, viewport: element.clientHeight, targetTag: target?.tagName, targetY: target?.getBoundingClientRect().y });
            if (timeline.active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    }, placeholderSelector);
    try {
        await content.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        // Global CSS makes these native smooth scrolls. A card being virtualized
        // only proves that scrolling started, not that the first scroll finished.
        await expect.poll(() => content.evaluate((element) => Math.abs(element.scrollHeight - element.clientHeight - element.scrollTop))).toBeLessThan(2);
        await expect(page.locator(cardSelector)).toHaveCount(0);
        const placeholder = page.locator(placeholderSelector);
        await expect(placeholder).toHaveAttribute('aria-hidden', 'true');
        await content.evaluate((element) => { element.scrollTop = 0; });
        await expect.poll(() => content.evaluate((element) => Math.abs(element.scrollTop))).toBeLessThan(1);
        const restored = page.locator(cardSelector);
        await expect(restored).toBeVisible();
        // IO replaces placeholder nodes as the native scroll settles. Require
        // continuous mounted, correctly sized content across twelve real frames.
        await expect.poll(() => content.evaluate((element, { cardSelector, expanded }) => new Promise((done) => {
            let count = 0;
            let maxError = 0;
            const sample = () => {
                const target = element.querySelector(cardSelector);
                maxError = Math.max(maxError, target ? Math.abs(target.getBoundingClientRect().height - expanded) : expanded);
                if (++count < 12) requestAnimationFrame(sample);
                else done(maxError);
            };
            requestAnimationFrame(sample);
        }), { cardSelector, expanded })).toBeLessThan(2);
        const stableFrames = await content.evaluate((element, selector) => new Promise((done) => {
            const start = performance.now();
            const samples = [];
            const sample = () => {
                const target = element.querySelector(selector);
                samples.push({ elapsed: performance.now() - start, top: element.scrollTop, scrollHeight: element.scrollHeight, mounted: Boolean(target), height: target?.getBoundingClientRect().height ?? null });
                if (performance.now() - start < 2_000) requestAnimationFrame(sample);
                else done(samples);
            };
            requestAnimationFrame(sample);
        }), cardSelector);
        await testInfo.attach('intel-restored-stability-frames', { body: JSON.stringify({ expanded, frames: stableFrames }, null, 2), contentType: 'application/json' });
        expect(stableFrames.every((frame) => frame.mounted && Math.abs(frame.height - expanded) < 2 && Math.abs(frame.top) < 1)).toBe(true);
        // A temporarily shorter scroll range can clamp a native smooth scroll
        // before its true endpoint. Virtualization must preserve the full grid,
        // including the first frame of each remounted card.
        const heightRange = await page.evaluate(() => {
            const heights = window.__intelScrollTimeline.frames.map((frame) => frame.height);
            return Math.max(...heights) - Math.min(...heights);
        });
        expect(heightRange, 'Virtualization preserves the scroll range throughout the roundtrip').toBeLessThan(2);
    } finally {
        const scrollFrames = await page.evaluate(() => { window.__intelScrollTimeline.active = false; return window.__intelScrollTimeline.frames; });
        await testInfo.attach('intel-native-scroll-frames', { body: JSON.stringify(scrollFrames, null, 2), contentType: 'application/json' });
    }
    await shot(page, testInfo, 'intel-expanded-after-virtualization');
});

test('TEST-BROWSER-CROSS-TAB-001 main progress reaches Intel and Intel changes reach an already open map', async ({ page, context }, testInfo) => {
    await mainReady(page);
    const intel = await context.newPage();
    await intel.goto('/intel/?type=nar_col_lv003_1');
    const intelCard = intel.locator('[data-intel-archive="nar_col_lv003_1"]');
    await expect(intelCard).toBeVisible();
    await expect(intelCard).toHaveAttribute('aria-pressed', 'false');
    const search = page.locator('[data-search-input="true"]');
    await search.fill('nar_col_lv003_1');
    const result = page.locator('form button').filter({ hasText: 'Letter from Valley IV' });
    await expect(result).toHaveCount(1);
    await result.click();
    await expect.poll(async () => (await pointState(page)).point).toBe('300030037');
    const detail = page.locator('[data-font-region="detail"][data-state="open"]');
    await expect(detail).toBeVisible();
    // The detail's type artwork is its existing collect/uncollect action.
    await detail.locator('img').first().locator('..').click();
    await expect(intelCard).toHaveAttribute('aria-pressed', 'true');
    await intelCard.click();
    await expect(intelCard).toHaveAttribute('aria-pressed', 'false');
    const progressSnapshot = () => page.evaluate(async () => {
        const entry = performance.getEntriesByType('resource').findLast((resource) => new URL(resource.name).pathname === '/src/store/userRecord.ts');
        if (!entry) throw new Error('Canonical userRecord module was not loaded');
        const { useUserRecordStore } = await import(entry.name);
        return { memory: useUserRecordStore.getState().activePoints.includes('300030037'), persisted: JSON.parse(localStorage.getItem('points-storage')).state.activePoints.includes('300030037'), module: entry.name };
    });
    await testInfo.attach('cross-tab-canonical-progress', { body: JSON.stringify(await progressSnapshot(), null, 2), contentType: 'application/json' });
    await expect.poll(async () => {
        const { memory, persisted } = await progressSnapshot();
        return { memory, persisted };
    }).toEqual({ memory: false, persisted: false });
    await shot(page, testInfo, 'main-after-intel-uncollect');
    await shot(intel, testInfo, 'intel-after-main-roundtrip');
});

test('TEST-BROWSER-HUB-001 full shell changes tabs, localizes dates and saves one pending avatar', async ({ page, services }, testInfo) => {
    services.user = { ...browserUser };
    services.overviewCounts = { imageCount: 1, commentCount: 1, pendingCount: 0 };
    services.contributions.set('image:', { items: [contribution('image-1', null, 'image')], nextCursor: null });
    services.contributions.set('comment:', { items: [contribution('comment-1', 'A browser contribution')], nextCursor: null });
    await page.goto('/me/');
    await expect(page).toHaveURL(/\/me\/content$/);
    await expect(page.getByText('Browser reader', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Comments (1)', exact: true }).click();
    await expect(page.getByText('A browser contribution', { exact: true })).toBeVisible();
    const time = page.locator('time[datetime="2026-05-21T03:28:31Z"]').first();
    await expect(time).toContainText('05-21-2026');
    await page.getByRole('button', { name: 'Choose language', exact: true }).click();
    await page.getByRole('radio', { name: 'Japanese', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja-JP');
    await page.keyboard.press('Escape');
    await expect(time).toContainText('2026-05-21');
    // Navigation is the app router; this is not a store-only profile mount.
    await page.locator('nav[aria-label] a[href="/me/profile"]').click();
    const save = deferred();
    services.handle('PATCH', '/auth/v1/profile', async ({ body }) => {
        await save.promise;
        services.user = { ...services.user, ...body };
        return { body: { user: services.user } };
    });
    await page.locator('input[name="avatar"][value="2"]').check();
    await expect(page.locator('input[name="avatar"][value="3"]')).toBeDisabled();
    expect(services.requests.filter((entry) => entry.method === 'PATCH' && entry.path === '/auth/v1/profile')).toHaveLength(1);
    save.resolve();
    await expect(page.locator('input[name="avatar"][value="2"]')).toBeChecked();
    await expect(page.locator('input[name="avatar"][value="3"]')).toBeEnabled();
    expect(services.user.avatar).toBe(2);
    await shot(page, testInfo, 'hub-avatar-saved');
    await page.goBack();
    await expect(page).toHaveURL(/\/me\/content$/);
    // Content is remounted on route navigation and intentionally starts at Images.
    await page.getByRole('tab').filter({ hasText: '(1)' }).nth(1).click();
    await expect(page.getByText('A browser contribution', { exact: true })).toBeVisible();
});

test('TEST-BROWSER-HUB-AUTH-001 a paginated 401 logs in in place and resumes the same cursor', async ({ page, services }, testInfo) => {
    services.user = { ...browserUser };
    services.overviewCounts.commentCount = 21;
    services.contributions.set('image:', { items: [], nextCursor: null });
    services.contributions.set('comment:', { items: Array.from({ length: 20 }, (_, index) => contribution(`page1-${index}`, `Saved comment ${index}`)), nextCursor: 'second-page' });
    let expired = false;
    services.handle('GET', '/me/v1/contributions', ({ url }) => {
        const kind = url.searchParams.get('kind');
        const cursor = url.searchParams.get('cursor') || '';
        if (kind === 'comment' && cursor === 'second-page') {
            if (!expired) { expired = true; services.user = null; return { status: 401, body: { code: 'UNAUTHORIZED', message: 'Unauthorized' } }; }
            return { body: { items: [contribution('page2', 'Recovered second page')], nextCursor: null } };
        }
        return { body: services.contributions.get(`${kind}:`) };
    });
    await page.goto('/me/content');
    await page.getByRole('tab', { name: 'Comments (21)', exact: true }).click();
    await expect(page.getByText('Saved comment 0', { exact: true })).toBeVisible();
    const documentToken = await page.evaluate(() => { window.__hubDocumentToken = Math.random(); return window.__hubDocumentToken; });
    const more = page.getByRole('button', { name: 'Load more', exact: true });
    await more.scrollIntoViewIfNeeded();
    // Native IntersectionObserver may already have requested this page. The
    // explicit pagination control covers the same cursor when it has not.
    if (!expired) {
        try { await more.click({ timeout: 2_000 }); }
        catch (error) { if (!expired) throw error; }
    }
    await expect(page.locator('#access-email')).toBeVisible();
    await expect(page).toHaveURL(/\/me\/content$/);
    // This clean browser has no persisted "logged in before" preference.
    // Use the existing mode switch rather than pre-seeding an auth-store flag.
    const signIn = page.getByRole('button', { name: 'Sign in here.', exact: true });
    if (await signIn.isVisible()) await signIn.click();
    await page.locator('#access-email').fill(browserUser.email);
    await page.locator('#access-password').fill('BrowserPassword123');
    // The existing access form auto-submits valid credentials after both fields blur.
    await page.locator('#access-password').press('Tab');
    await expect(page.getByText('Recovered second page', { exact: true })).toBeVisible();
    await expect(page.getByText('Saved comment 0', { exact: true })).toHaveCount(1);
    await expect(page.locator('#access-email')).toHaveCount(0);
    expect(await page.evaluate(() => window.__hubDocumentToken)).toBe(documentToken);
    expect(services.requests.filter((entry) => entry.path === '/me/v1/contributions' && entry.query.includes('cursor=second-page'))).toHaveLength(2);
    await shot(page, testInfo, 'hub-restored-pagination');
});


test('TEST-BROWSER-HUB-CONTENT-001 contribution cards occupy a reachable scrolling viewport across routes', contributionRoute);
