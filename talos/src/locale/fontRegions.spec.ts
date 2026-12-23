import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Requirements } from './fontConfig';

const presets = vi.hoisted(() => ({} as Partial<Record<'CN' | 'HK' | 'JP', Requirements>>));
vi.mock('./fontConfig', () => ({
    manifests: { CN: '/CN.json', HK: '/HK.json', JP: '/JP.json' },
    requirements: presets,
}));

import { createFontRegions, type FontScope } from './fontRegions';

type Pending = {
    font: FontFace;
    source: string;
    resolve: (font: FontFace) => void;
    reject: (error: Error) => void;
};
let pending: Pending[];
let fonts: Set<FontFace>;
let controller: ReturnType<typeof createFontRegions>;

beforeEach(() => {
    pending = [];
    fonts = new Set();
    Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: fonts,
    });
    vi.stubGlobal(
        'FontFace',
        class {
            constructor(public family: string, source: string) {
                this._source = source;
            }
            _source: string;
            load() {
                return new Promise<FontFace>((resolve, reject) =>
                    pending.push({
                        font: this as unknown as FontFace,
                        source: this._source,
                        resolve,
                        reject,
                    }),
                );
            }
        },
    );
    vi.stubGlobal(
        'fetch',
        vi.fn((url: string) =>
            Promise.resolve({
                ok: true,
                json: () =>
                    Promise.resolve({
                        region: url.includes('HK') ? 'HK' : url.includes('JP') ? 'JP' : 'CN',
                        version: 'v1',
                        maps: ['U+4E00', 'U+4E8C'],
                        faces: {
                            r: {
                                base: { file: 'base.woff2', map: 0, bytes: 10 },
                                extra: {
                                    file: 'extra.woff2',
                                    map: 1,
                                    bytes: 10,
                                },
                            },
                        },
                    }),
            }),
        ),
    );
    controller = createFontRegions(document, 'CN');
});

afterEach(() => {
    controller.stop();
    delete presets.CN;
    delete presets.HK;
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

function owner(text: string, scope?: FontScope) {
    const element = document.createElement('div');
    document.body.append(element);
    return {
        element,
        area: controller.register(element, [{ faces: ['r'], text }], { scope }),
    };
}
const resolve = (index: number) => pending[index].resolve(pending[index].font);
const alias = (element: HTMLElement) => element.style.getPropertyValue('--font-r');

async function readyOwner() {
    const first = owner('一');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    resolve(0);
    await first.area.ready;
    return first;
}

describe('shared native font shards', () => {
    it('shares pending shards without delaying a smaller owner behind an unrelated shard', async () => {
        const complete = owner('一二');
        const subset = owner('一');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        resolve(0);
        await subset.area.ready;
        expect(fonts.size).toBe(1);
        expect(complete.element.style.getPropertyValue('--font-r')).toContain(
            'pending',
        );
        resolve(1);
        await complete.area.ready;
        expect(fonts.size).toBe(2);
        expect(complete.element.style.getPropertyValue('--font-r')).toBe(
            subset.element.style.getPropertyValue('--font-r'),
        );
        subset.area.stop();
        expect(fonts.size).toBe(2);
    });

    it('reuses a prepared shard for content warmup and retains the old complete alias while growing', async () => {
        const first = owner('一');
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        resolve(0);
        await first.area.ready;
        const alias = first.element.style.getPropertyValue('--font-r');
        const warm = controller.preloadRuns([{ faces: ['r'], text: '一二' }]);
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        first.area.update([{ faces: ['r'], text: '一二' }]);
        expect(first.element.style.getPropertyValue('--font-r')).toBe(alias);
        expect(fonts.size).toBe(1);
        resolve(1);
        await warm;
        await first.area.ready;
        expect(pending).toHaveLength(2);
        expect(fonts.size).toBe(2);
    });

    it('does not register a late result after its content owner and document are stopped', async () => {
        const first = owner('一二');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        first.area.stop();
        controller.stop();
        resolve(0);
        resolve(1);
        await first.area.ready;
        expect(fonts.size).toBe(0);
    });

    it('keeps locale aliases distinct even when their manifests share a shard URL', async () => {
        const first = owner('一');
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        resolve(0);
        await first.area.ready;
        const before = first.element.style.getPropertyValue('--font-r');
        const switchLanguage = controller.setRegion('HK');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(first.element.style.getPropertyValue('--font-r')).toBe(before);
        resolve(1);
        await switchLanguage;
        expect(first.element.style.getPropertyValue('--font-r')).toContain(
            '-HK-r',
        );
        expect(fonts.size).toBe(2);
    });

    it('retries a failed shared shard instead of retaining a rejected cache entry', async () => {
        const first = owner('二');
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        pending[0].reject(new Error('offline'));
        await first.area.ready;
        expect(fonts.size).toBe(0);
        const retried = controller.setRegion('CN');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        resolve(1);
        await retried;
        expect(fonts.size).toBe(1);
        warning.mockRestore();
    });

    it('joins the observed language switch and reconciles owner text updated during it', async () => {
        presets.CN = { ui: { r: ['base'] }, shell: { r: ['base'] } };
        presets.HK = presets.CN;
        const first = owner('一');
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        resolve(0);
        await first.area.ready;
        const before = first.element.style.getPropertyValue('--font-r');
        const changed = vi.fn();
        first.element.addEventListener('fontregionchange', changed);
        const explicit = controller.setRegion('HK', () => true);
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        const observed = controller.setRegion('HK');
        expect(observed).toBe(explicit);
        first.area.update([{ faces: ['r'], text: '二', localized: 'game' }]);
        expect(first.element.style.getPropertyValue('--font-r')).toBe(before);
        resolve(1);
        await Promise.all([explicit, observed]);
        expect(first.element.style.getPropertyValue('--font-r')).toContain('-HK-r');
        expect(changed).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(pending[2].font.family).toContain('-HK-r');
        resolve(2);
        await first.area.ready;
        expect(changed).toHaveBeenCalledTimes(2);
    });

    it('cancels both callers of a superseded transition before activation', async () => {
        const first = owner('一');
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        resolve(0);
        await first.area.ready;
        const older = controller.setRegion('HK', () => true);
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        const observed = controller.setRegion('HK');
        const latest = controller.setRegion('JP');
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        resolve(2);
        await latest;
        resolve(1);
        await Promise.all([older, observed]);
        expect(first.element.style.getPropertyValue('--font-r')).toContain('-JP-r');
        expect([...fonts].some((font) => font.family.includes('-HK-r'))).toBe(false);
    });

    it('retains a failed target region and retries it on later owner demand without switching to a third language', async () => {
        presets.CN = { ui: { r: ['base'] }, shell: { r: ['base'] } };
        presets.HK = presets.CN;
        const shell = controller.register(document.body);
        const first = owner('一');
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        resolve(0);
        await Promise.all([shell.ready, first.area.ready]);
        const bodyBefore = document.body.style.getPropertyValue('--font-r');
        expect(bodyBefore).toContain('-CN-r');

        const explicit = controller.setRegion('HK');
        const observed = controller.setRegion('HK');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(pending[1].font.family).toContain('-HK-r');
        pending[1].reject(new Error('offline'));
        await expect(explicit).rejects.toThrow('offline');
        await expect(observed).rejects.toThrow('offline');
        expect(document.body.style.getPropertyValue('--font-r')).toBe(bodyBefore);

        first.area.update([{ faces: ['r'], text: '二', localized: 'game' }]);
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(pending[2].font.family).toContain('-HK-r');
        resolve(2);
        await vi.waitFor(() =>
            expect(document.body.style.getPropertyValue('--font-r')).toContain('-HK-r'),
        );
        await vi.waitFor(() => expect(pending).toHaveLength(4));
        expect(pending[3].font.family).toContain('-HK-r');
        expect(pending[3].source).toContain('extra.woff2');
        resolve(3);
        await first.area.ready;
        expect(first.element.style.getPropertyValue('--font-r')).toContain('-HK-r');
    });

    it('retries a failed target region on explicit retryPendingRegion and returns undefined once healthy', async () => {
        presets.CN = { ui: { r: ['base'] }, shell: { r: ['base'] } };
        presets.HK = presets.CN;
        const shell = controller.register(document.body);
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        resolve(0);
        await shell.ready;

        const switching = controller.setRegion('HK');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        pending[1].reject(new Error('offline'));
        await expect(switching).rejects.toThrow('offline');
        expect(document.body.style.getPropertyValue('--font-r')).toContain('-CN-r');

        const retried = controller.retryPendingRegion();
        expect(retried).toBeDefined();
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(pending[2].font.family).toContain('-HK-r');
        resolve(2);
        await retried;
        expect(document.body.style.getPropertyValue('--font-r')).toContain('-HK-r');
        expect(controller.retryPendingRegion()).toBeUndefined();
    });

    it('keeps newly mounted and initializing owners on the pending target without requesting old-region shards', async () => {
        presets.CN = { ui: { r: ['base'] }, shell: { r: ['base'] } };
        presets.HK = presets.CN;
        const shell = controller.register(document.body);
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        resolve(0);
        await shell.ready;

        const initializing = owner('一');
        await initializing.area.ready;
        const initializingExtra = owner('二');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(pending[1].font.family).toContain('-CN-r');

        const switching = controller.setRegion('HK');
        initializingExtra.area.update([{ faces: ['r'], text: '一' }]);
        const late = owner('二');
        expect(late.element.style.getPropertyValue('--font-r')).toContain('pending');

        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(pending[2].font.family).toContain('-HK-r');
        expect(pending[2].source).toContain('base.woff2');

        resolve(2);
        await vi.waitFor(() => expect(pending).toHaveLength(4));
        expect(pending[3].font.family).toContain('-HK-r');
        expect(pending[3].source).toContain('extra.woff2');
        resolve(1);
        resolve(3);
        await switching;
        await Promise.all([initializing.area.ready, initializingExtra.area.ready, late.area.ready]);
        expect(initializingExtra.element.style.getPropertyValue('--font-r')).toContain('-HK-r');
        expect(late.element.style.getPropertyValue('--font-r')).toContain('-HK-r');
    });

    it('keeps a background owner mounted during a switch pending until its own shards commit', async () => {
        const critical = await readyOwner();
        const switching = controller.setRegion('HK');
        const background = owner('二', 'background');
        const settled = vi.fn();
        const ready = background.area.ready.then(settled);

        await vi.waitFor(() => expect(pending).toHaveLength(2));
        resolve(1);
        await switching;
        expect(alias(critical.element)).toContain('-HK-r');
        expect(alias(background.element)).toContain('pending');

        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(pending[2].font.family).toContain('-HK-r');
        expect(settled).not.toHaveBeenCalled();
        resolve(2);
        await ready;
        expect(alias(background.element)).toContain('-HK-r');
    });

    it('settles a deferred background owner on switch failure and refreshes it after retry', async () => {
        await readyOwner();
        const switching = controller.setRegion('HK');
        const background = owner('二', 'background');
        const ready = background.area.ready;

        await vi.waitFor(() => expect(pending).toHaveLength(2));
        pending[1].reject(new Error('offline'));
        await expect(switching).rejects.toThrow('offline');
        await ready;
        expect(alias(background.element)).toContain('pending');

        const retry = controller.retryPendingRegion();
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        resolve(2);
        await retry;
        await vi.waitFor(() => expect(pending).toHaveLength(4));
        expect(pending[3].font.family).toContain('-HK-r');
        resolve(3);
        await background.area.ready;
        expect(alias(background.element)).toContain('-HK-r');
    });

    it('carries a deferred background owner across a superseded switch', async () => {
        await readyOwner();
        const older = controller.setRegion('HK');
        const background = owner('二', 'background');
        const settled = vi.fn();
        const ready = background.area.ready.then(settled);

        await vi.waitFor(() => expect(pending).toHaveLength(2));
        const latest = controller.setRegion('JP');
        resolve(1);
        await older;
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        resolve(2);
        await latest;
        await vi.waitFor(() => expect(pending).toHaveLength(4));
        expect(pending[3].font.family).toContain('-JP-r');
        expect(alias(background.element)).toContain('pending');
        expect(settled).not.toHaveBeenCalled();
        resolve(3);
        await ready;
        expect(alias(background.element)).toContain('-JP-r');
    });

    it('settles a deferred background owner when it stops during a switch', async () => {
        await readyOwner();
        const switching = controller.setRegion('HK');
        const background = owner('二', 'background');
        const ready = background.area.ready;
        background.area.stop();
        await ready;
        expect(alias(background.element)).toBe('');

        await vi.waitFor(() => expect(pending).toHaveLength(2));
        resolve(1);
        await switching;
    });

    it.each(['critical', 'background'] as const)('prevents an initializing %s owner from activating old fonts during a switch', async (scope) => {
        await readyOwner();
        const initializing = owner('二', scope);
        const settled = vi.fn();
        const ready = initializing.area.ready.then(settled);
        await vi.waitFor(() => expect(pending).toHaveLength(2));

        const switching = controller.setRegion('HK');
        resolve(1);
        await vi.waitFor(() => expect(pending[2]?.font.family).toContain('-HK-r'));
        expect(alias(initializing.element)).toContain('pending');
        expect(settled).not.toHaveBeenCalled();
        expect(fonts.has(pending[1].font)).toBe(false);

        resolve(2);
        await vi.waitFor(() => expect(pending[3]?.font.family).toContain('-HK-r'));
        resolve(3);
        await switching;
        await ready;
        expect(alias(initializing.element)).toContain('-HK-r');
    });

    it('resumes an initializing owner when switching back to the active region', async () => {
        const initializing = owner('一');
        const ready = initializing.area.ready;
        await vi.waitFor(() => expect(pending).toHaveLength(1));
        const switching = controller.setRegion('HK');
        await vi.waitFor(() => expect(pending).toHaveLength(2));

        const back = controller.setRegion('CN');
        resolve(0);
        await back;
        await ready;
        expect(alias(initializing.element)).toContain('-CN-r');
        resolve(1);
        await switching;
        expect(alias(initializing.element)).toContain('-CN-r');
        expect(fonts.has(pending[1].font)).toBe(false);
    });

    it('reconciles background owners and localized shards when returning before the post-commit task', async () => {
        const critical = owner('一');
        const background = owner('一', 'background');
        const localized = owner('一');
        localized.area.update([
            { faces: ['r'], text: '一' },
            { faces: ['r'], text: '二', localized: 'game' },
        ]);
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        resolve(0);
        resolve(1);
        await Promise.all([critical.area.ready, background.area.ready, localized.area.ready]);
        expect(alias(background.element)).toContain('-CN-r');

        const switching = controller.setRegion('HK');
        await vi.waitFor(() => expect(pending[2]?.font.family).toContain('-HK-r'));
        resolve(2);
        await switching;
        expect(alias(critical.element)).toContain('-HK-r');
        expect(alias(background.element)).toContain('-CN-r');

        const superseded = controller.setRegion('JP');
        const back = controller.setRegion('HK');
        const hkExtra = () => pending.find(({ font, source }) =>
            font.family.includes('-HK-r') && source.includes('extra.woff2'),
        );
        await vi.waitFor(() => expect(hkExtra()).toBeDefined());
        await vi.waitFor(() => expect(pending.some(({ font }) => font.family.includes('-JP-r'))).toBe(true));
        for (const { font, resolve } of pending)
            if (font.family.includes('-JP-r') || font === hkExtra()?.font) resolve(font);
        await Promise.all([superseded, back, background.area.ready]);

        expect(alias(critical.element)).toContain('-HK-r');
        expect(alias(background.element)).toContain('-HK-r');
        expect(alias(localized.element)).toContain('-HK-r');
        expect(fonts.has(hkExtra()!.font)).toBe(true);
    });

    it('skips old-region FontFace loads when the initial manifest arrives during a switch', async () => {
        vi.resetModules();
        const { createFontRegions } = await import('./fontRegions');
        const fresh = createFontRegions(document, 'CN');
        const fetchMock = vi.mocked(fetch);
        const fetchManifest = fetchMock.getMockImplementation()!;
        let cnFetchEntered = false;
        let releaseManifest!: () => void;
        const held = new Promise<void>((resolve) => { releaseManifest = resolve; });
        fetchMock.mockImplementationOnce(async (url) => {
            cnFetchEntered = typeof url === 'string' && url.endsWith('/CN.json');
            await held;
            return fetchManifest(url);
        });
        try {
            const element = document.createElement('div');
            document.body.append(element);
            const initializing = fresh.register(element, [{ faces: ['r'], text: '一' }]);
            const ready = initializing.ready;
            await vi.waitFor(() => expect(cnFetchEntered).toBe(true));
            const switching = fresh.setRegion('HK');
            await vi.waitFor(() => expect(pending[0]?.font.family).toContain('-HK-r'));

            releaseManifest();
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(pending).toHaveLength(1);
            expect(alias(element)).toContain('pending');
            resolve(0);
            await switching;
            await ready;
            expect(alias(element)).toContain('-HK-r');
        } finally {
            releaseManifest();
            fresh.stop();
        }
    });

    it('retries a failed target when an owner updates with identical runs', async () => {
        const first = await readyOwner();
        const switching = controller.setRegion('HK');
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        pending[1].reject(new Error('offline'));
        await expect(switching).rejects.toThrow('offline');
        expect(alias(first.element)).toContain('-CN-r');

        first.area.update([{ faces: ['r'], text: '一' }]);
        await vi.waitFor(() => expect(pending[2]?.font.family).toContain('-HK-r'));
        resolve(2);
        await vi.waitFor(() => expect(alias(first.element)).toContain('-HK-r'));
    });
});

it('keeps captured owner readiness pending through PiP adoption and settles it on unmount', async () => {
    const { fontLoader, migrateFontRegions, registerFontRegion, stopFontLoader } = await import('./fontLoader');
    const pip = document.implementation.createHTMLDocument('pip');
    const pipFonts = new Set<FontFace>();
    Object.defineProperty(pip, 'fonts', { value: pipFonts });
    const element = document.createElement('div');
    document.body.append(element);
    await fontLoader(document, 'CN');
    await fontLoader(pip, 'CN');
    const registered = registerFontRegion(element, [{ faces: ['r'], text: '一' }], { scope: 'background' });
    try {
        const ready = registered.ready;
        const settled = vi.fn();
        void ready.then(settled);
        await vi.waitFor(() => expect(pending).toHaveLength(1));

        pip.body.append(pip.adoptNode(element));
        migrateFontRegions();
        resolve(0);
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        expect(registered.ready).toBe(ready);
        expect(settled).not.toHaveBeenCalled();
        expect(alias(element)).toBe('"OEM-pending-r"');
        expect(pipFonts.size).toBe(0);

        resolve(1);
        await ready;
        expect(alias(element)).toBe(`"${pending[1].font.family}"`);
        expect(alias(element)).toContain('-CN-r');
        expect(pipFonts).toEqual(new Set([pending[1].font]));

        registered.update([{ faces: ['r'], text: '二' }]);
        const stopped = vi.fn();
        void registered.ready.then(stopped);
        await vi.waitFor(() => expect(pending).toHaveLength(3));
        expect(stopped).not.toHaveBeenCalled();
        registered.stop();
        await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
        resolve(2);
    } finally {
        registered.stop();
        stopFontLoader(pip);
        stopFontLoader(document);
    }
});

it.each([
    { outcome: 'the destination font loads', stop: false },
    { outcome: 'the owner stops', stop: true },
])('keeps captured background refresh readiness pending after PiP adoption until $outcome', async ({ stop }) => {
    const { fontLoader, migrateFontRegions, registerFontRegion, stopFontLoader, switchFontRegion } = await import('./fontLoader');
    const pip = document.implementation.createHTMLDocument('pip');
    const pipFonts = new Set<FontFace>();
    Object.defineProperty(pip, 'fonts', { value: pipFonts });
    const element = document.createElement('div');
    document.body.append(element);
    await fontLoader(document, 'CN');
    const registered = registerFontRegion(element, [{ faces: ['r'], text: '一' }], { scope: 'background' });
    try {
        await vi.waitFor(() => expect(pending[0]?.font.family).toContain('-CN-r'));
        resolve(0);
        await registered.ready;

        await switchFontRegion('HK');
        await vi.waitFor(() => expect(pending[1]?.font.family).toContain('-HK-r'));
        const refreshReady = registered.ready;
        const settled = vi.fn();
        void refreshReady.then(settled);

        await fontLoader(pip, 'HK');
        pip.body.append(pip.adoptNode(element));
        migrateFontRegions();
        resolve(1);
        await vi.waitFor(() => expect(pending[2]?.font.family).toContain('-HK-r'));
        expect(settled).not.toHaveBeenCalled();
        expect(registered.ready).toBe(refreshReady);
        expect(alias(element)).toBe('"OEM-pending-r"');
        expect(pipFonts.size).toBe(0);

        if (stop) {
            registered.stop();
            await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
            expect(pipFonts.size).toBe(0);
            resolve(2);
        } else {
            resolve(2);
            await refreshReady;
            expect(alias(element)).toBe(`"${pending[2].font.family}"`);
            expect(pipFonts).toEqual(new Set([pending[2].font]));
        }
    } finally {
        registered.stop();
        stopFontLoader(pip);
        stopFontLoader(document);
    }
});
