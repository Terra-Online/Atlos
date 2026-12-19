import L from 'leaflet';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it('shares the main map tile cache keys and item artwork on a standalone origin', async () => {
    const host = 'https://cdn.example.test/_dev/endfield/atlos';
    vi.stubGlobal('__ASSETS_HOST', host);
    vi.stubGlobal('__APP_VERSION__', 'unrelated-build');
    vi.stubGlobal('__TILE_VERSIONS__', {
        clips: { Dijiang: 'map', 'Dijiang/0//0_0': 'block' },
        satellite: { Dijiang: 'satellite' },
    });
    const { createMapTileLayer } = await import('@/services/map/core/tileLayer');
    const { getItemIconUrl } = await import('@/services/assets/resource');
    const map = L.map(document.createElement('div'), { crs: L.CRS.Simple }).setView([0, 0], 0);
    try {
        const coords = Object.assign(L.point(1, 2), { z: 0 });
        const clips = createMapTileLayer('Dijiang', 'clips', '', 5).addTo(map);
        const satellite = createMapTileLayer('Dijiang', 'satellite', '', 5).addTo(map);
        expect(clips.getTileUrl(coords)).toBe(`${host}/clips/Dijiang/0/1_2.webp?v=block`);
        expect(satellite.getTileUrl(coords)).toBe(`${host}/satellite/Dijiang/0/1_2.webp?v=satellite`);
        expect(getItemIconUrl('guest_terminal')).toBe(`${host}/assets/images/item/guest_terminal.webp`);
    } finally {
        map.remove();
    }
});

it('keeps the original tile version when no shared tile revisions are provided', async () => {
    vi.stubGlobal('__APP_VERSION__', 'map-build');
    const { getTileResourceUrl } = await import('@/services/assets/resource');
    expect(getTileResourceUrl('Dijiang/0/1_2.webp')).toBe('/clips/Dijiang/0/1_2.webp?v=map-build');
});
