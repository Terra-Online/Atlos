import { withModuleRecovery } from '@/lib/dom/useRetryImport';

export const loadPlanar = withModuleRecovery(() => import('./planar'));

const requested = new Set<string>();

/** Warm the HTTP cache only. The first real import owns CSS installation, evaluation and recovery. */
export function preparePlanar() {
    const assets = document.querySelector<HTMLMetaElement>('meta[name="atlos-planar-assets"]')?.content;
    if (!assets || !navigator.onLine) return;
    for (const url of assets.split(' ')) {
        if (requested.has(url)) continue;
        requested.add(url);
        void fetch(url).then(async (response) => {
            if (!response.ok) throw new Error('Planar asset HTTP ' + response.status);
            await response.arrayBuffer();
        }).catch(() => requested.delete(url));
    }
}
