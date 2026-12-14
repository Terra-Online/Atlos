import L from 'leaflet';
import { expect, it, vi } from 'vitest';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { createMapTileLayer } from './tileLayer';

vi.mock('@/data/map/satelliteCoverage.json', () => ({
    default: { version: 1, regions: {
        Wuling: {
            '0': { light: { '0': [0, 1] }, night: { '0': [0, 0] } },
            '1': { light: { '0': [0, 3] } },
        },
        Dijiang: { '0': { '': { '0': [0, 1] } } },
    } },
}));

it('follows the applied theme only when enabled, keeping daytime tiles where night coverage is missing', async () => {
    const host = document.createElement('div');
    Object.defineProperties(host, { clientWidth: { value: 400 }, clientHeight: { value: 200 } });
    const any3d = L.Browser.any3d;
    Object.defineProperty(L.Browser, 'any3d', { value: true });
    const map = L.map(host, { crs: L.CRS.Simple, zoomAnimation: false, zoomSnap: 0 }).setView([-100, 200], 0.35);
    const root = document.documentElement;
    const theme = root.dataset.theme;
    const prefs = useUiPrefsStore.getState();
    const tiles = () => Array.from(host.querySelectorAll<HTMLImageElement>('img.leaflet-tile'), image =>
        new URL(image.src).pathname.split('/').slice(-3).join('/')).sort();
    try {
        root.dataset.theme = 'dark';
        prefs.setPrefsSatelliteTheme(false);
        const layer = createMapTileLayer('Wuling', 'satellite', '', 5).addTo(map);
        expect(map.getZoom()).toBe(0.35);
        useUiPrefsStore.setState({ satelliteOverride: 'dark' });
        expect(tiles()).toEqual(['light/0/1_0.webp', 'night/0/0_0.webp']);
        useUiPrefsStore.setState({ satelliteOverride: 'light' });
        expect(tiles()).toEqual(['light/0/0_0.webp', 'light/0/1_0.webp']);
        prefs.setPrefsSatelliteTheme(true);
        expect(tiles()).toEqual(['light/0/1_0.webp', 'night/0/0_0.webp']);
        root.dataset.theme = 'light';
        await Promise.resolve();
        expect(tiles()).toEqual(['light/0/0_0.webp', 'light/0/1_0.webp']);
        root.dataset.theme = 'dark';
        await Promise.resolve();
        expect(tiles()).toEqual(['light/0/1_0.webp', 'night/0/0_0.webp']);
        expect(map.getZoom()).toBe(0.35);
        layer.remove();
        createMapTileLayer('Dijiang', 'satellite', '', 5).addTo(map);
        const original = host.querySelector('img.leaflet-tile');
        root.dataset.theme = 'light';
        await Promise.resolve();
        expect(tiles()).toEqual(['Dijiang/0/0_0.webp', 'Dijiang/0/1_0.webp']);
        expect(host.querySelector('img.leaflet-tile')).toBe(original);
    } finally {
        map.remove();
        Object.defineProperty(L.Browser, 'any3d', { value: any3d });
        if (theme === undefined) delete root.dataset.theme;
        else root.dataset.theme = theme;
        useUiPrefsStore.setState(prefs, true);
    }
});
