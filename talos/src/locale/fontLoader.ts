import { getFontRegionForLocale, type FontRegion } from '@/lib/i18n/lang';
import {
    createFontRegions,
    type FontRegionOptions,
    type FontScope,
} from './fontRegions';
import {
    loadManifest,
    preloadFontBytes,
    type Region,
    type TextRun,
} from './fontShards';
import { shellFiles } from './fontConfig';

const fontRegions: Region[] = ['CN', 'HK', 'JP'];
const shellPrefetches = new Map<Region, Promise<void>>();

export type { FontRegionOptions, FontScope };

/** Start immutable shell bytes without waiting for the (larger) manifest. */
function preloadShellFiles(region: Region): Promise<void> {
    const existing = shellPrefetches.get(region);
    if (existing) return existing;
    const files = Object.values(shellFiles[region] || {}).flat();
    const pending = preloadFontBytes(files);
    shellPrefetches.set(region, pending);
    void pending.catch(() => shellPrefetches.delete(region));
    return pending;
}

/** Warm region indexes while the language picker is visible.
 *
 * Do not start shell downloads for every locale here. The picker is opened
 * immediately before a user chooses one target, so warming all regions makes
 * unrelated font work compete with the selected language and with the app's
 * current content. The row hover/focus path warms the selected region instead.
 */
export function preloadFontManifests(): void {
    for (const region of fontRegions) {
        void loadManifest(region).catch(() => undefined);
    }
}

/** Warm only the selected region's current registered areas. */
export function preloadFontRegion(region: Exclude<FontRegion, null>): void {
    // The direct shell URLs overlap the manifest round trip. The area-aware
    // preparation below still verifies the manifest and keeps the atomic
    // registration contract.
    void Promise.all([
        preloadShellFiles(region),
        fontLoader().then(() =>
            Promise.all(
                [...documents.values()].map((state) =>
                    state.regions.preload(region),
                ),
            ),
        ),
    ]).catch(() => undefined);
}

const documents = new Map<
    Document,
    {
        regions: ReturnType<typeof createFontRegions>;
        language: MutationObserver;
    }
>();
const detectLanguage = (doc: Document): FontRegion =>
    getFontRegionForLocale(doc.documentElement.lang || navigator.language);

/** Start shell requests early; locale setup controls when the UI commits. */
export function fontLoader(
    doc: Document = document,
    initialRegion: FontRegion = detectLanguage(doc),
): Promise<void> {
    if (documents.has(doc) || !doc.fonts || typeof FontFace === 'undefined')
        return Promise.resolve();
    const regions = createFontRegions(doc, initialRegion);
    regions.register(doc.body);
    const language = new MutationObserver(() => {
        // An interactive locale commit can update lang while its explicit
        // switch is still pending. setRegion joins that transition.
        void regions
            .setRegion(detectLanguage(doc))
            .catch((error: unknown) =>
                console.warn('Font language switch failed:', error),
            );
    });
    language.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['lang'],
    });
    documents.set(doc, { regions, language });
    return Promise.resolve();
}

export const switchFontRegion = (
    region: FontRegion,
    isCurrent?: () => boolean,
): Promise<void> => {
    void fontLoader();
    return Promise.all(
        [...documents.values()].map((state) =>
            state.regions.setRegion(region, isCurrent),
        ),
    ).then(() => undefined);
};

export const retryPendingFontRegion = (): Promise<void> =>
    Promise.all(
        [...documents.values()].map((state) =>
            state.regions.retryPendingRegion()?.catch((error: unknown) =>
                console.warn('Font language switch failed:', error),
            ),
        ),
    ).then(() => undefined);

/** Prepare the same native faces later used by a concrete content owner. */
export async function preloadFontRuns(
    runs: TextRun[],
    doc: Document = document,
    region: FontRegion = detectLanguage(doc),
): Promise<void> {
    await fontLoader(doc, region);
    await documents.get(doc)?.regions.preloadRuns(runs, region);
}

export function getCurrentRegion(): FontRegion {
    return detectLanguage(document);
}

export const stopFontLoader = (doc: Document): void => {
    const state = documents.get(doc);
    state?.language.disconnect();
    state?.regions.stop();
    documents.delete(doc);
};

const owners = new Set<() => void>();

/** Register actual component data, including interpolation and pseudo-element text. */
export function registerFontRegion(
    element: HTMLElement,
    initialRuns: TextRun[],
    options?: FontRegionOptions,
) {
    let runs = initialRuns;
    let doc = element.ownerDocument;
    void fontLoader(doc);
    let area = documents.get(doc)?.regions.register(element, runs, options);
    let ready = Promise.resolve();
    let settleReady: (() => void) | undefined;
    let generation = 0;
    let stopped = false;
    let watched: Promise<void> | undefined;

    const ensureDeferred = () => {
        if (settleReady) return;
        ready = new Promise<void>((resolve) => {
            settleReady = resolve;
        });
    };
    const finishReady = () => {
        settleReady?.();
        settleReady = undefined;
    };
    const track = (target: typeof area) => {
        if (!target) {
            finishReady();
            return;
        }
        const pending = target.ready;
        if (pending === watched) return;
        const current = ++generation;
        watched = pending;
        ensureDeferred();
        void pending.finally(() => {
            if (!stopped && current === generation) finishReady();
        });
    };
    track(area);
    const migrate = () => {
        if (stopped || doc === element.ownerDocument) return;
        // Stopping the old area settles its local readiness. Captured owner
        // promises must instead follow the registration in the new document.
        generation++;
        area?.stop();
        doc = element.ownerDocument;
        void fontLoader(doc);
        area = documents.get(doc)?.regions.register(element, runs, options);
        track(area);
    };
    owners.add(migrate);
    return {
        get ready() {
            if (!stopped) track(area);
            return ready;
        },
        update(next: TextRun[]) {
            if (stopped) return;
            runs = next;
            migrate();
            area?.update(runs);
            track(area);
        },
        stop() {
            stopped = true;
            generation++;
            area?.stop();
            finishReady();
            owners.delete(migrate);
        },
    };
}

/** PiP explicitly adopts existing React nodes without remounting their refs. */
export function migrateFontRegions() {
    for (const migrate of owners) migrate();
}
