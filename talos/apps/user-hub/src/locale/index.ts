import { readInitialLocale, persistLocale, deepGet, createRequestGuard } from '@main/lib/i18n/runtime';
import { create } from 'zustand';
import { startTransition } from 'react';
import {
    getFontRegionForLocale,
    getLocaleContentCandidates,
    normalizeLang,
    toBCP47,
    type Lang,
} from '@main/lib/i18n/lang';
import { switchFontRegion } from '@main/locale/fontLoader';
import { retryLoad } from '@main/lib/async/retryLoad';

type Catalog = Record<string, unknown>;
type JsonModule = { default: Catalog };
export type Bundle = { ui: Catalog; fallback: Catalog };
type State = Bundle & { locale: Lang };

const modules = import.meta.glob<JsonModule>('./data/ui/*.json');
const loaders = new Map(
    Object.entries(modules).map(([file, loader]) => [
        file
            .split('/')
            .pop()
            ?.replace(/\.json$/i, '')
            .toLowerCase(),
        loader,
    ]),
);
const resolveLoader = (locale: Lang) => {
    for (const candidate of getLocaleContentCandidates(locale)) {
        const loader = loaders.get(candidate.toLowerCase());
        if (loader) return loader;
    }
    return undefined;
};

const useI18nStore = create<State>(() => ({
    locale: readInitialLocale(),
    ui: {},
    fallback: {},
}));
const promises = new Map<Lang, Promise<Bundle>>();

const loadLocale = (locale: Lang): Promise<Bundle> => {
    const cached = promises.get(locale);
    if (cached) return cached;
    const promise = Promise.all([
        resolveLoader(locale)?.() ?? Promise.resolve({ default: {} }),
        loaders.get('en-us')?.() ?? Promise.resolve({ default: {} }),
    ])
        .then(([ui, fallback]) => ({
            ui: ui.default,
            fallback: fallback.default,
        }))
        .catch((error: unknown) => {
            promises.delete(locale);
            throw error;
        });
    promises.set(locale, promise);
    return promise;
};

const beginRequest = createRequestGuard();
const loadAndSet = async (locale: Lang, retryCatalog = false) => {
    const isCurrent = beginRequest();
    const previous = useI18nStore.getState();
    const hasCatalog = Object.keys(previous.ui).length > 0;
    const catalogPromise = retryCatalog
        ? retryLoad(() => loadLocale(locale), { onRetry: (error) => console.warn('Initial user-hub locale unavailable; retrying:', error) })
        : loadLocale(locale);
    const dataPromise = catalogPromise.catch((error: unknown) => {
        if (hasCatalog && isCurrent())
            void switchFontRegion(getFontRegionForLocale(previous.locale), isCurrent)
                .catch((failure: unknown) => console.warn('Font restore failed:', failure));
        throw error;
    });
    const fontsPromise = switchFontRegion(getFontRegionForLocale(locale), isCurrent)
        .catch((error: unknown) => console.warn('Font switch failed:', error));
    const data = hasCatalog
        ? await dataPromise
        : (await Promise.all([dataPromise, fontsPromise]))[0];
    if (!isCurrent()) return false;
    useI18nStore.setState({ locale, ...data });
    document.documentElement.lang = toBCP47(locale);
    return true;
};

const translate = (
    { ui, fallback }: Bundle,
    key: string,
    missing = '',
): string => {
    // Keep English fallback inside the app, including nested keys missing from a locale.
    const value = deepGet(ui, key) ?? deepGet(fallback, key);
    return typeof value === 'string' ? value : missing;
};

export const useLocale = () => useI18nStore((state) => state.locale);
export const getCurrentLocale = () => useI18nStore.getState().locale;
export const useTranslateUI = () => {
    const data = useI18nStore((state) => state);
    return (key: string): string => translate(data, key);
};
export const translateUI = (key: string, fallback = ''): string =>
    translate(useI18nStore.getState(), key, fallback);

export const setLocale = async (locale: string) => {
    const normalized = normalizeLang(locale);
    if (await loadAndSet(normalized)) persistLocale(normalized);
};

/** Apply the app catalog after a shared locale selection. */
export const setLocaleData = async (locale: string) => {
    const normalized = normalizeLang(locale);
    const isCurrent = beginRequest();
    const data = await loadLocale(normalized);
    if (!isCurrent()) return;
    useI18nStore.setState({ locale: normalized, ...data });
};

/** Apply a preloaded catalog inside the shared language commit. */
export const applyLocaleData = (locale: string, data: Bundle) => {
    startTransition(() => {
        useI18nStore.setState({ locale: normalizeLang(locale), ...data });
    });
};

export const preloadLocale = (locale: string) => loadLocale(normalizeLang(locale));

export const i18nInitPromise = loadAndSet(getCurrentLocale(), true);
