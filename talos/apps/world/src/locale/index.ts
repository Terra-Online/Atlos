import { create } from 'zustand';
import { getCurrentLocale, normalizeLang, setLocale } from '@/locale';
import { world as english } from './data/ui/en-US.json';

type Messages = typeof english;
const loaders = import.meta.glob<{ world: Messages }>(
    ['./data/ui/*.json', '!./data/ui/en-US.json'],
    { import: 'default' },
);
const catalogs = new Map<string, Messages>([['en-US', english]]);
// Even when a locale chunk is unreachable, the error page must still be usable.
const useCatalog = create(() => ({ messages: english }));
export const useWorld = () => useCatalog((state) => state.messages);

export async function preloadLocale(lang: string) {
    const locale = normalizeLang(lang);
    if (catalogs.has(locale)) return;
    const load = loaders[`./data/ui/${locale}.json`];
    if (load) {
        const { world } = await load();
        catalogs.set(locale, world);
    }
}

// The language dialog and a map-originated switch both commit alongside
// the shared labels and fonts. A late startup load must not undo a switch.
let committed = false;
export function applyLocaleData(lang: string) {
    committed = true;
    useCatalog.setState({ messages: catalogs.get(normalizeLang(lang)) ?? english });
}

export function setWorldLocale(lang: string, isCurrent: () => boolean) {
    return setLocale(lang, isCurrent, async () => {
        await preloadLocale(lang);
        return () => applyLocaleData(lang);
    });
}

const initial = getCurrentLocale();
void preloadLocale(initial).then(() => {
    if (!committed) applyLocaleData(initial);
}).catch((error: unknown) => console.warn('World translation unavailable', error));
