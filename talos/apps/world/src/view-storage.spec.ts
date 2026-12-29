import { afterEach, expect, it, vi } from 'vitest';
import type { Viewer } from '@endfield/noclip-viewer/host';
import {
    displayOptions,
    readView,
    writeView,
    type SavedView,
} from './view-storage';

// The validator uses current option types as its schema, not renderer internals.
const defaults = {
    sky: true,
    exposure: 0,
    budgetMiB: 768,
    detailDistance: 160,
    foliageDensity: 1,
    maxTexels: 0,
    tonemapper: 'game',
    debugView: 'lit',
    hlodTiers: [true, true, true],
    environmentPin: null,
    depthOfField: false,
    aperture: 32,
    focusDistance: 10,
} satisfies Partial<Viewer['options']>;
const view: SavedView = {
    version: 1,
    route: '/0vQEA7m',
    release: 'release',
    scene: 'scene',
    level: 'level',
    subregion: 'DJ_1',
    tier: 1,
    position: [12, 34, 56],
    yaw: 1.2,
    pitch: -0.3,
    fovY: 0.4,
    speed: 80,
    options: { sky: false, exposure: 1 },
};
afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
});

it.each(['/world/', '/world/0vQEA7m', '/world/?region=DJ_1', '/world/r0vQEA7m'])(
    'restores the mounted route %s without dropping its base',
    (route) => {
        writeView({ ...view, route });
        expect(readView(defaults)?.route).toBe(route);
    },
);

it('round-trips the full view without changing unrelated storage or rewriting unchanged state', () => {
    localStorage.setItem('atlos-layer-storage', 'unchanged');
    const write = vi.spyOn(localStorage, 'setItem');
    writeView(view);
    writeView(view);
    expect(write).toHaveBeenCalledTimes(1);
    expect(readView(defaults)).toEqual(view);
    expect(localStorage.getItem('atlos-layer-storage')).toBe('unchanged');
});

it('keeps the ship speed separate and preserves a valid view when that preference is missing or corrupt', () => {
    writeView({ ...view, shipSpeed: 12 });
    expect(readView(defaults)).toMatchObject({ speed: 80, shipSpeed: 12 });
    for (const shipSpeed of [undefined, -1, 5001]) {
        writeView({ ...view, shipSpeed });
        const saved = readView(defaults);
        expect(saved?.speed).toBe(80);
        expect(saved?.shipSpeed).toBeUndefined();
    }
});

it('rejects corrupt, unsupported and unsafe camera records', () => {
    for (const patch of [
        { version: 2 },
        { position: [1, 2] },
        { fovY: 0 },
        { speed: -1 },
        { route: '//other.test/' },
        { pitch: 10 },
    ]) {
        localStorage.setItem(
            'world-view',
            JSON.stringify({ ...view, ...patch }),
        );
        expect(readView(defaults)).toBeNull();
    }
    localStorage.setItem('world-view', '{');
    expect(readView(defaults)).toBeNull();
});

it('keeps valid display options but excludes scene overrides and malformed values', () => {
    expect(
        displayOptions(
            {
                sky: false,
                exposure: 2,
                budgetMiB: 64,
                tonemapper: ['game'],
                debugView: 'unknown',
                hlodTiers: [true, false],
                environmentPin: 9,
                environmentEnabled: { 1: false },
                extra: true,
            },
            defaults,
        ),
    ).toEqual({ sky: false, exposure: 2, budgetMiB: 64 });
});

it('tolerates inaccessible storage', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
        throw new Error('blocked');
    });
    expect(readView(defaults)).toBeNull();
    expect(() => writeView(view)).not.toThrow();
});

it('restores streaming settings and ignores obsolete or invalid values', () => {
    const options = { detailDistance: 320, foliageDensity: 0.75, maxTexels: 512 };
    writeView({ ...view, options });
    expect(readView(defaults)?.options).toEqual(options);
    expect(displayOptions({ maxSse: 4, maxTexels: 0 }, defaults)).toEqual({ maxTexels: 0 });
    expect(
        displayOptions({ detailDistance: 0, foliageDensity: 2, maxTexels: -1 }, defaults),
    ).toEqual({});
});

it('persists photography in the existing view record and rejects invalid lens values', () => {
    const options = { depthOfField: true, aperture: 1.4, focusDistance: 12.5 };
    writeView({ ...view, options });
    expect(readView(defaults)?.options).toEqual(options);
    expect(
        displayOptions(
            { depthOfField: 'true', aperture: 0, focusDistance: Infinity },
            defaults,
        ),
    ).toEqual({});
    expect(
        displayOptions({ aperture: 32, focusDistance: 10000 }, defaults),
    ).toEqual({ aperture: 32, focusDistance: 10000 });
    expect(
        displayOptions({ aperture: 33, focusDistance: -1 }, defaults),
    ).toEqual({});
});
