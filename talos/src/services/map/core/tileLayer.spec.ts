import L from 'leaflet';
import { expect, it, vi } from 'vitest';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { getTileResourceUrl } from '@/services/assets/resource';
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

it('versions resolved Leaflet coordinates and preload URLs together, including night fallback', () => {
    const map = L.map(document.createElement('div'), { crs: L.CRS.Simple }).setView([0, 0], 0);
    const prefs = useUiPrefsStore.getState();
    const coords = (x: number) => Object.assign(L.point(x, 0), { z: 0 });
    vi.stubGlobal('__TILE_VERSIONS__', {
        clips: { 'Wuling/0//-1_0': 'west', 'Wuling/0//0_0': 'east', 'Wuling/0/_b1/0_0': 'floor' },
        satellite: { 'Wuling/0/light/0_0': 'day', 'Wuling/0/night/0_0': 'night', 'Dijiang/0//0_0': 'ship' },
    });
    try {
        const base = createMapTileLayer('Wuling', 'clips', '', 5).addTo(map);
        expect(base.getTileUrl(coords(-1))).toBe('/clips/Wuling/0/-1_0.webp?v=west');
        expect(base.getTileUrl(coords(0))).toBe('/clips/Wuling/0/0_0.webp?v=east');
        expect(base.getTileUrl(coords(0))).toBe(getTileResourceUrl('Wuling/0/0_0.webp'));
        const floor = createMapTileLayer('Wuling', 'clips', '_b1', 5).addTo(map);
        expect(floor.getTileUrl(coords(0))).toBe('/clips/Wuling/0/0_0_b1.webp?v=floor');
        const ship = createMapTileLayer('Dijiang', 'satellite', '', 5).addTo(map);
        expect(ship.getTileUrl(coords(0))).toBe('/satellite/Dijiang/0/0_0.webp?v=ship');
        useUiPrefsStore.setState({ satelliteOverride: 'dark' });
        const themed = createMapTileLayer('Wuling', 'satellite', '', 5).addTo(map);
        expect(themed.getTileUrl(coords(0))).toBe('/satellite/Wuling/night/0/0_0.webp?v=night');
        expect(themed.getTileUrl(coords(1))).toBe('/satellite/Wuling/light/0/1_0.webp?v=day');
    } finally {
        map.remove();
        useUiPrefsStore.setState(prefs, true);
        vi.unstubAllGlobals();
    }
});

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
