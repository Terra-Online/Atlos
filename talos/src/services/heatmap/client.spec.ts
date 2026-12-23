import { afterEach, expect, it, vi } from 'vitest';
import { decodeTile, heatmapWindows, readManifest, readRaster, type Manifest } from './client';
import { getHeatmapScene, getPlanarHeatmapScenes, getRegionPlanarHeatmapScenes, noScenes } from './scenes';

vi.mock('@/services/http/authRuntime', () => ({ getAuthBase: () => 'https://heatmap.test' }));
afterEach(() => vi.unstubAllGlobals());

const scene = getHeatmapScene('base01_lv001', 0)!;
const path = '/locator/heatmap/v1/v2/base01_lv001/p/current/498984';
const from = '2026-12-01T00:00:00.000Z';
const to = '2026-12-03T00:00:00.000Z';
const manifest: Manifest = {
    v: 1, policyEpoch: 'v2', gridVersion: 2, scene: scene.id, mapId: scene.mapId, levelId: scene.levelId,
    floor: 0, cellSize: 2, tileSize: 256, lods: [0], from, to, publishedThrough: to, detailFrom: from,
    blocks: [{ from, to, tileUrl: `${path}/{lod}/{tx}/{tz}.hm` }],
};

function tile(width: 4 | 8, cells: ReadonlyArray<readonly [number, bigint]>) {
    const buffer = new ArrayBuffer(8 + 256 * 256 * width);
    const view = new DataView(buffer);
    view.setUint32(0, 0x31304d48, true);
    view.setUint8(4, 2);
    view.setUint8(5, width);
    for (const [index, count] of cells) {
        if (width === 4) view.setUint32(8 + width * index, Number(count), true);
        else view.setBigUint64(8 + width * index, count, true);
    }
    return buffer;
}

it('keeps unsigned tile counts exact and rejects malformed payloads', () => {
    expect(decodeTile(tile(4, [[31, 0xffff_ffffn]]))(31)).toBe(0xffff_ffff);
    expect(decodeTile(tile(8, [[65535, 0xffff_ffff_ffff_ffffn]]))(65535)).toBe(0xffff_ffff_ffff_ffffn);
    const legacy = tile(4, []);
    new DataView(legacy).setUint8(4, 1);
    expect(() => decodeTile(legacy)).toThrow('header');
    const invalid = tile(8, []);
    new DataView(invalid).setUint16(6, 1, true);
    expect(() => decodeTile(invalid)).toThrow('header');
    expect(() => decodeTile(tile(4, []).slice(0, -1))).toThrow('length');
});

it('loads a current-version snapshot anonymously and places its negative tiles on the cell grid', async () => {
    const fetch = vi.fn((url: URL, options: RequestInit) => {
        expect(options.credentials).toBe('omit');
        if (url.pathname === '/locator/heatmap') {
            expect(Object.fromEntries(url.searchParams)).toEqual({ scene: scene.id, window: 'current' });
            return Promise.resolve(Response.json(manifest));
        }
        if (url.pathname.endsWith('/0/-1/-1.hm')) {
            return Promise.resolve(new Response(tile(8, [[0, 100n], [65535, 0xffff_ffff_ffff_ffffn]])));
        }
        return Promise.resolve(new Response(null, { status: 204 }));
    });
    vi.stubGlobal('fetch', fetch);
    const signal = new AbortController().signal;
    const response = await readManifest(scene, 'current', signal);
    const result = await readRaster(scene, response, signal);
    expect(result).toMatchObject({ scene, bounds: [-512, -512, 512, 512], width: 512, height: 512 });
    const pixels = result!.pixels;
    expect(pixels[(255 * 512 + 255) * 4 + 3]).toBe(212);
    expect(pixels[3]).toBeLessThan(212);
    expect(pixels[(255 * 512 + 256) * 4 + 3]).toBeGreaterThan(0);
    expect(pixels[(384 * 512 + 384) * 4 + 3]).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(5);
});

it('preserves exact colors across a tile corner without wrapping at the edge of a sparse row', async () => {
    vi.stubGlobal('fetch', (url: URL) => Promise.resolve(url.pathname.endsWith('/-1/-1.hm')
        ? new Response(tile(4, [[0, 5n], [65535, 5n]]))
        : new Response(null, { status: 204 })));
    const result = await readRaster(scene, manifest, new AbortController().signal);
    const color = (x: number, z: number) => {
        const offset = (z * result!.width + x) * 4;
        return Array.from(result!.pixels.subarray(offset, offset + 4));
    };
    expect(color(0, 0)).toEqual([255, 225, 110, 212]);
    expect(color(511, 0)).toEqual([255, 50, 32, 0]);
    expect(color(256, 255)).toEqual([255, 113, 60, 94]);
    expect(color(256, 256)).toEqual([255, 71, 41, 39]);
    expect(color(256, 257)).toEqual([255, 50, 32, 0]);
});

it('keeps expired tiles distinct from published empty tiles', async () => {
    const signal = new AbortController().signal;
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    expect(await readRaster(scene, { ...manifest, blocks: [] }, signal)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(await readRaster(scene, manifest, signal)).toBeNull();
    fetch.mockResolvedValue(new Response(null, { status: 404 }));
    await expect(readRaster(scene, manifest, signal)).rejects.toMatchObject({ status: 404 });
});

it('uses canonical level and tier keys for overlapping outdoor and independent areas', () => {
    expect(getPlanarHeatmapScenes('WL_2', 0).map(({ id }) => id)).toEqual(['map02_lv002', 'indie_dg005']);
    expect(getPlanarHeatmapScenes('WL_4', 4).map(({ id }) => id)).toEqual(['indie_dg007.f4']);
    expect(getHeatmapScene('indie_dg016', -1)).toMatchObject({ mapId: 'indie_dg016', id: 'indie_dg016.f-1' });
    expect(getHeatmapScene('dung01_wrdg001', -3)).toMatchObject({ mapId: 'dung01', id: 'dung01_wrdg001.f-3' });
    expect(getHeatmapScene('base01_lv001', 1)).toBeUndefined();
});

it('offers three windows and reuses scenes across equivalent region lookups', () => {
    expect(heatmapWindows).toEqual(['current', '120d', 'all']);
    const scenes = getRegionPlanarHeatmapScenes(['WL_1', 'WL_2'], 0);
    expect(scenes.map(({ id }) => id)).toEqual(['map02_lv001', 'map02_lv002', 'indie_dg005']);
    expect(getRegionPlanarHeatmapScenes(['WL_1', 'WL_2'], 0)).toBe(scenes);
    expect(getRegionPlanarHeatmapScenes(['WL_1', 'WL_2'], 5)).toBe(noScenes);
});
