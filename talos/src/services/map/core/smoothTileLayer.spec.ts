import L from 'leaflet';
import { expect, it } from 'vitest';
import { prepareContinuousMap, setContinuousView } from './continuousView';
import { SmoothTileLayer } from './smoothTileLayer';

it('positions new tiles in 2D and scales the level container in 3D', () => {
    const host = document.createElement('div');
    Object.defineProperties(host, {
        clientWidth: { value: 300 },
        clientHeight: { value: 200 },
    });
    const any3d = L.Browser.any3d;
    Object.defineProperty(L.Browser, 'any3d', { value: true });
    const map = prepareContinuousMap(L.map(host, {
        crs: L.CRS.Simple,
        zoomSnap: 0,
        zoomAnimation: false,
    }));

    try {
        const center = L.latLng(-200, 200);
        new SmoothTileLayer('/{z}/{x}_{y}.webp', { tileSize: 200 }, {
            zooms: { '0': { '': { '0': [0, 1], '1': [0, 1] } } },
        }).addTo(map);
        setContinuousView(map, center, 0);
        const tile = host.querySelector<HTMLImageElement>('img[src$="/1_1.webp"]')!;
        expect(tile.style.transform).toBe('translate(150px, 100px)');
        expect(L.DomUtil.getPosition(tile)).toEqual(L.point(150, 100));

        setContinuousView(map, center, 0.25);
        const level = tile.parentElement!;
        const transform = level.style.transform;
        expect(transform).toMatch(/^translate3d\(/);
        expect(transform.endsWith(` scale(${map.getZoomScale(0.25, 0)})`)).toBe(true);
    } finally {
        map.remove();
        Object.defineProperty(L.Browser, 'any3d', { value: any3d });
    }
});
