import { readInitialLocale, persistLocale, deepGet, mergeCatalogs, createRequestGuard } from '@main/lib/i18n/runtime';
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import { startTransition } from 'react';
import {
  SUPPORTED_LANGS,
  getFontRegionForLocale,
  getLocaleContentCandidates,
  hasFullSupport,
  normalizeLang,
  toBCP47,
  type Lang,
} from '@main/lib/i18n/lang';
import { switchFontRegion } from '@main/locale/fontLoader';
import { retryLoad } from '@main/lib/async/retryLoad';

export {
  FULL_LANGS,
  UI_ONLY_LANGS,
  SUPPORTED_LANGS,
  canonicalizeLocaleAlias,
  getFontRegionForLocale,
  getLangDisplayCode,
  getLangFromUrlCode,
  getLangUrlCode,
  getLocaleContentCandidates,
  getProjectLangNameKey,
  getTargetLang,
  hasFullSupport,
  isUIOnly,
  LANG_NATIVE_LABELS,
  normalizeLang,
  normalizeProjectLangKey,
  pickSupportedLang,
  resolveFileContentLocale,
  toBCP47,
  type FontRegion,
  type Lang,
} from '@main/lib/i18n/lang';

export interface I18nBundle {
  game: Record<string, unknown>;
  ui: Record<string, unknown>;
}

type JsonModule = { default: Record<string, unknown> };
const localeModules: Record<string, () => Promise<JsonModule>> = import.meta.glob<JsonModule>('./data/**/*.json');
const resolveLoader = (namespace: 'ui' | 'game', locale: string) => {
  const candidates = getLocaleContentCandidates(locale).map((candidate) => candidate.toLowerCase());
  return Object.entries(localeModules).find(([file]) => {
    if (!file.includes(`/data/${namespace}/`)) return false;
    const name = file.split('/').pop()?.replace(/\.json$/i, '').toLowerCase();
    return Boolean(name && candidates.includes(name));
  })?.[1];
};

type I18nState = {
  locale: Lang;
  data: I18nBundle;
};

const useI18nStore: UseBoundStore<StoreApi<I18nState>> = create<I18nState>(() => ({
  locale: readInitialLocale(),
  data: { game: {}, ui: {} },
}));
const localePromises = new Map<Lang, Promise<I18nBundle>>();

const loadLocale = (locale: Lang): Promise<I18nBundle> => {
  const cached = localePromises.get(locale);
  if (cached) return cached;
  const promise = (async () => {
    const uiLoader = resolveLoader('ui', locale);
    const englishUiLoader = locale === 'en-US' ? undefined : resolveLoader('ui', 'en-US');
    const gameLocale = hasFullSupport(locale) ? locale : 'en-US';
    const gameLoader = resolveLoader('game', gameLocale);
    const [ui, englishUi, game] = await Promise.all([
      uiLoader?.() ?? Promise.resolve({ default: {} }),
      englishUiLoader?.() ?? Promise.resolve({ default: {} }),
      gameLoader?.() ?? Promise.resolve({ default: {} }),
    ]);
    return {
      ui: englishUiLoader ? mergeCatalogs(englishUi.default, ui.default) : ui.default,
      game: game.default,
    };
  })().catch((error) => {
    localePromises.delete(locale);
    throw error;
  });
  localePromises.set(locale, promise);
  return promise;
};

const beginRequest = createRequestGuard();
const loadAndSet = async (locale: Lang, retryCatalog = false) => {
  const isCurrent = beginRequest();
  const previous = useI18nStore.getState();
  const hasCatalog = Object.keys(previous.data.ui).length > 0;
  const catalogPromise = retryCatalog
    ? retryLoad(() => loadLocale(locale), { onRetry: (error) => console.warn('Initial Intel locale unavailable; retrying:', error) })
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
  useI18nStore.setState({ locale, data });
  document.documentElement.lang = toBCP47(locale);
  return true;
};

export const useLocale = () => useI18nStore((state) => state.locale);
export const getCurrentLocale = () => useI18nStore.getState().locale;

export const useTranslate = () => {
  const data = useI18nStore((state) => state.data);
  return <T = string,>(key: string): T => deepGet(data, key) as T;
};

export const useTranslateUI = () => {
  const translate = useTranslate();
  return (key: string): string => translate<string>(`ui.${key}`) ?? '';
};

export const useTranslateGame = () => {
  const translate = useTranslate();
  return (key: string): string => translate<string>(`game.${key}`) ?? '';
};

export const translateUI = (key: string, fallback = ''): string => {
  const value = deepGet(useI18nStore.getState().data.ui, key);
  return typeof value === 'string' ? value : fallback;
};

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
  useI18nStore.setState({ locale: normalized, data });
};

/** Apply a preloaded catalog inside the shared language commit. */
export const applyLocaleData = (locale: string, data: I18nBundle) => {
  startTransition(() => {
    useI18nStore.setState({ locale: normalizeLang(locale), data });
  });
};

export const preloadLocale = (locale: string) => loadLocale(normalizeLang(locale));

export const preloadAllLanguages = async (current: Lang = getCurrentLocale()) => {
  await Promise.allSettled(SUPPORTED_LANGS.filter((locale) => locale !== current).map(loadLocale));
};

export const i18nInitPromise = loadAndSet(readInitialLocale(), true);
