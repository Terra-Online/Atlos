import { afterEach, expect, it, vi } from 'vitest';
import { packIndex } from '@atlos/world-format/edition';
import { createScenes } from './scene';

const launch = {
    catalog: 'https://data.test/releases/test/index.json',
    point: '1',
    region: 'Valley_4',
    subregion: 'VL_1',
};
const catalog = {
    format: 'oem-noclip' as const,
    version: 1 as const,
    release: 'test',
    source: { buildGuid: 'build', contentHash: 'content' },
    packages: {
        map01: { path: 'map01/', generation: 'a'.repeat(32), version: 2 },
        map02: { path: 'map02/', generation: 'b'.repeat(32), version: 2 },
    },
    files: { VL_1: 'points.json' },
    pointIndex: { '1': 'VL_1', '2': 'VL_1' },
    pointScenes: { '1': 'map01', '2': 'map02' },
};
const companion = {
    version: 1,
    release: catalog.release,
    controls: [],
    missions: [],
    labels: {},
    points: ['map01', 'map02'].map((scene, index) => ({
        id: String(index + 1),
        scene,
        level: 'level',
        region: launch.region,
        subregion: launch.subregion,
        tier: 0,
        position: [1, 2, 3],
        condition: null,
        locks: [],
        unknown: [],
        presets: [{ id: 'a', label: 'A', satisfies: true, picks: {} }],
    })),
};

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('starts a mixed partition from its bundled edition without fetching an index', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', (input: string) => {
        seen.push(input);
        if (input.endsWith('points.json')) return Response.json(companion);
        return new Response('core');
    });
    const scenes = createScenes({ ...launch, point: '2' }, [{
        catalog: launch.catalog,
        index: packIndex(catalog),
        points: [],
        subregions: ['VL_1'],
    }]);
    const result = await scenes.start(scenes.initial).ready;
    expect(result?.target.scene).toBe('map02');
    expect(seen.some((url) => url.endsWith('index.json'))).toBe(false);
    expect(seen.some((url) => url.includes('/map02/'))).toBe(true);
    expect(seen.some((url) => url.includes('/map01/'))).toBe(false);
    expect(scenes.canResumeView).toBe(true);
    const jump = scenes.start({ point: '1' });
    expect((await jump.ready)?.target.id).toBe('1');
    // The old camera still belongs to point 2 until the jump commits its URL.
    scenes.stop();
    expect(scenes.destination).toEqual({ point: '1' });
    expect(scenes.canResumeView).toBe(false);
    const recovery = scenes.start(scenes.destination);
    expect((await recovery.ready)?.target.id).toBe('1');
    scenes.markDisplayed(recovery.request);
    expect(scenes.canResumeView).toBe(true);
});

it('warms an indexed overview in a mixed partition without giving point visits its focus', async () => {
    const pending = Promise.withResolvers<Response>();
    const seen: string[] = [];
    vi.stubGlobal('fetch', (input: string) => {
        seen.push(input);
        return input.endsWith('points.json') ? pending.promise : new Response('core');
    });
    const scenes = createScenes({ ...launch, point: '' }, [{
        catalog: launch.catalog, index: packIndex(catalog), points: [], subregions: ['VL_1'],
        overviews: { VL_1: { scene: 'map01', level: 'level', focus: [8, 13] } },
    }]);
    const chosen = scenes.start(scenes.initial);
    await vi.waitFor(() => expect(seen.some(url => url.endsWith('/map01/core.czar'))).toBe(true));
    pending.resolve(Response.json(companion));
    expect((await chosen.ready)?.focus).toEqual([8, 13]);
    expect((await scenes.start({ point: '1' }).ready)?.focus).toBeUndefined();
});

it.each([false, true])('preloads a shared region only for a unique scene (mixed %s)', async (mixed) => {
    const pending = Promise.withResolvers<Response>();
    const seen: string[] = [];
    vi.stubGlobal('fetch', (input: string) => {
        seen.push(input);
        if (input.endsWith('points.json')) return pending.promise;
        return new Response('core');
    });
    const scenes = createScenes({ ...launch, point: '' }, [{
        catalog: launch.catalog,
        index: packIndex({
            ...catalog,
            pointScenes: { ...catalog.pointScenes, '2': mixed ? 'map02' : 'map01' },
        }),
        points: [],
        subregions: ['VL_1'],
    }]);
    const chosen = scenes.start(scenes.initial);
    await vi.waitFor(() => expect(seen.some((url) => url.endsWith('points.json'))).toBe(true));
    expect(seen.filter((url) => url.includes('/map01/'))).toHaveLength(mixed ? 0 : 1);
    pending.resolve(Response.json(mixed ? companion : {
        ...companion, points: [companion.points[0]],
    }));
    expect((await chosen.ready)?.target.scene).toBe('map01');
    expect(seen.filter((url) => url.includes('/map01/'))).toHaveLength(1);
    expect(seen.some((url) => url.includes('/map02/'))).toBe(false);
});

it('shares retries after a disconnected catalog request without restarting the scene', async () => {
    vi.useFakeTimers();
    let tries = 0;
    let cores = 0;
    vi.stubGlobal('fetch', (input: string) => {
        if (input.endsWith('index.json')) {
            if (++tries <= 2) return Promise.reject(new TypeError('Failed to fetch'));
            return Promise.resolve(Response.json(catalog));
        }
        if (input.endsWith('points.json')) return Promise.resolve(Response.json(companion));
        cores++;
        return Promise.resolve(new Response('data'));
    });
    const scenes = createScenes(launch);
    const early = scenes.start(scenes.initial);
    await vi.advanceTimersByTimeAsync(0);
    expect(tries).toBe(1);
    const viewer = scenes.start(scenes.initial);
    await vi.runAllTimersAsync();
    expect(await early.ready).toBeNull();
    expect((await viewer.ready)?.target.id).toBe('1');
    expect(tries).toBe(3);
    expect(cores).toBe(1);
});

it('bounds connection retries and stops them when the scene is abandoned', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetch);
    const scenes = createScenes(launch);
    const failed = expect(scenes.start(scenes.initial).ready).rejects.toThrow('Failed to fetch');
    await vi.advanceTimersByTimeAsync(5000);
    await failed;
    expect(fetch).toHaveBeenCalledTimes(3);

    fetch.mockClear();
    const cancelled = expect(scenes.start(scenes.initial).ready)
        .rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    scenes.stop();
    await vi.advanceTimersByTimeAsync(5000);
    await cancelled;
    expect(fetch).toHaveBeenCalledOnce();
});

it('reports an HTTP refusal without replaying the catalog request', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    const scenes = createScenes(launch);
    await expect(scenes.start(scenes.initial).ready).rejects.toThrow('403');
    expect(fetch).toHaveBeenCalledOnce();
});

it('opens the only shipped region from home without redirecting unknown deep links', async () => {
    const hallId = '9800000002';
    const ship = {
        ...catalog,
        packages: { map01: catalog.packages.map01 },
        files: { DJ_1: 'ship.json' },
        pointIndex: { '1': 'DJ_1', [hallId]: 'DJ_1' },
        pointScenes: { '1': 'map01', [hallId]: 'map01' },
    };
    const data = {
        ...companion,
        points: [
            { ...companion.points[0], region: 'Dijiang', subregion: 'DJ_1' },
            {
                ...companion.points[0],
                id: hallId,
                region: 'Dijiang',
                subregion: 'DJ_1',
                view: {
                    key: 'noclip-point-view-v7:' + 'b'.repeat(64),
                    position: [1, 2, 3],
                    yaw: 0,
                    pitch: 0,
                    clear: true,
                },
            },
        ],
    };
    vi.stubGlobal('fetch', (input: string) => {
        if (input.endsWith('index.json')) return Response.json(ship);
        if (input.endsWith('ship.json')) return Response.json(data);
        return new Response('data');
    });
    const scenes = createScenes({ ...launch, point: '', home: true });
    const chosen = await scenes.start(scenes.initial).ready;
    expect(chosen).toMatchObject({
        target: { id: hallId, subregion: 'DJ_1' },
        entrance: true,
    });
    await expect(scenes.start({ point: '1' }).ready).resolves.toMatchObject({
        target: { id: '1' },
        entrance: false,
    });
    await expect(scenes.start({ point: '2' }).ready).rejects.toThrow(
        'not in this OEM release',
    );
    await expect(
        scenes.start({ region: 'Valley_4', subregion: 'VL_1' }).ready,
    ).rejects.toThrow('not in this OEM release');
});

it('falls back on an unavailable initial area but never retargets a bad point or an explicit selection', async () => {
    vi.stubGlobal('fetch', (input: string) => {
        if (input.endsWith('index.json')) return Response.json(catalog);
        if (input.endsWith('points.json')) return Response.json(companion);
        return new Response('core');
    });
    const scenes = createScenes({ ...launch, point: '', region: 'Weekraid_1', subregion: 'ES_1' });
    const result = await scenes.start(scenes.initial).ready;
    expect(result?.target.subregion).toBe('VL_1');
    await expect(scenes.start({ region: 'Weekraid_1', subregion: 'ES_1' }).ready)
        .rejects.toThrow('not in this OEM release');
    await expect(scenes.start({ point: '999' }).ready).rejects.toThrow('not in this OEM release');
});

it('isolates regional catalogs even when companions share file names and switches back by point', async () => {
    const url = 'https://data.test/ship/v2/index.json';
    const other = {
        ...catalog,
        release: 'ship',
        files: { DJ_1: 'points.json' },
        pointIndex: { '3': 'DJ_1' },
        pointScenes: { '3': 'map02' },
    };
    const target = { ...companion.points[1], id: '3', region: 'Dijiang', subregion: 'DJ_1' };
    const reads: string[] = [];
    vi.stubGlobal('fetch', (input: string) => {
        reads.push(input);
        if (input === url) return Response.json(other);
        if (input === launch.catalog) return Response.json(catalog);
        if (input.endsWith('/ship/v2/points.json'))
            return Response.json({ ...companion, release: 'ship', points: [target] });
        if (input.endsWith('/points.json')) return Response.json(companion);
        return new Response('data');
    });
    const scenes = createScenes({ ...launch, point: '3' }, [
        { catalog: launch.catalog, subregions: ['VL_1'], points: [] },
        { catalog: url, subregions: ['DJ_1'], points: ['3'] },
    ]);
    expect(scenes.subregions).toEqual(['VL_1', 'DJ_1']);
    expect((await scenes.start(scenes.initial).ready)?.target.id).toBe('3');
    expect(reads).not.toContain(launch.catalog);
    expect((await scenes.start({ point: '1' }).ready)?.target.id).toBe('1');
    const visit = scenes.start({ region: 'Dijiang', subregion: 'DJ_1' });
    expect((await visit.ready)?.target.id).toBe('3');
    await expect(scenes.start({ region: 'Valley_4', subregion: 'VL_2' }).ready)
        .rejects.toThrow('not in this OEM release');
});

it('loads the core before the companion arrives and reuses it for the opener and viewer', async () => {
    const pending = Promise.withResolvers<Response>();
    const requests: string[] = [];
    vi.stubGlobal('fetch', (input: string) => {
        requests.push(input);
        if (input.endsWith('index.json')) return Response.json(catalog);
        if (input.endsWith('points.json')) return pending.promise;
        return new Response('data');
    });
    const scenes = createScenes(launch);
    const warmup = scenes.start(scenes.initial);
    const core = 'https://data.test/releases/test/map01/core.czar';
    await vi.waitFor(() => expect(requests).toContain(core));
    const chosen = scenes.start({ point: '1' });
    pending.resolve(Response.json(companion));
    expect(await warmup.ready).toBeNull();
    const result = await chosen.ready;
    expect(result?.target.scene).toBe('map01');
    const bytes = await result?.source.readFile('core.czar');
    expect(new TextDecoder().decode(bytes)).toBe('data');
    expect(requests).toHaveLength(3);
});

it('aborts an obsolete core on a scene switch and recovers after a failed read', async () => {
    const started = Promise.withResolvers<AbortSignal>();
    let retry = false;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
        if (input.endsWith('index.json')) return Response.json(catalog);
        if (input.endsWith('points.json')) return Response.json(companion);
        if (input.includes('map01/')) {
            const signal = init.signal!;
            started.resolve(signal);
            return new Promise((_resolve, reject) =>
                signal.addEventListener('abort', () =>
                    reject(new DOMException('Cancelled', 'AbortError')),
                ),
            );
        }
        if (!retry) return new Response(null, { status: 503 });
        return new Response('data');
    });
    const scenes = createScenes(launch);
    scenes.start(scenes.initial);
    const signal = await started.promise;
    await expect(scenes.start({ point: '2' }).ready).rejects.toThrow('503');
    expect(signal.aborted).toBe(true);
    retry = true;
    const result = await scenes.start({ point: '2' }).ready;
    expect(result?.target.scene).toBe('map02');
});

it('resolves older releases from their companion and rejects stale navigation', async () => {
    let stale = true;
    vi.stubGlobal('fetch', (input: string) => {
        if (input.endsWith('index.json'))
            return Response.json({
                ...catalog,
                pointScenes: undefined,
                navigation: 'navigation.json',
            });
        if (input.endsWith('navigation.json'))
            return Response.json({
                version: 1,
                source: catalog.source,
                release: stale ? 'wrong' : catalog.release,
                generations: { map01: 'a'.repeat(32), map02: 'b'.repeat(32) },
                routes: [],
            });
        if (input.endsWith('points.json')) return Response.json(companion);
        return new Response('data');
    });
    const scenes = createScenes(launch);
    await expect(scenes.start(scenes.initial).ready).rejects.toThrow(
        'navigation does not match',
    );
    stale = false;
    const result = await scenes.start({ point: '2' }).ready;
    expect(result?.source.label).toBe('https://data.test/releases/test/map02/');
});

it('cancels a slow partition without restarting the same core on a new point', async () => {
    const pending = Promise.withResolvers<AbortSignal>();
    let cores = 0;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
        if (input.endsWith('index.json'))
            return Response.json({
                ...catalog,
                files: { ...catalog.files, WL_1: 'other.json' },
                pointIndex: { ...catalog.pointIndex, '3': 'WL_1' },
                pointScenes: { ...catalog.pointScenes, '3': 'map01' },
            });
        if (input.endsWith('points.json')) {
            const signal = init.signal!;
            pending.resolve(signal);
            return new Promise((_resolve, reject) =>
                signal.addEventListener('abort', () =>
                    reject(new DOMException('Cancelled', 'AbortError')),
                ),
            );
        }
        if (input.endsWith('other.json'))
            return Response.json({
                ...companion,
                points: [
                    { ...companion.points[0], id: '3', subregion: 'WL_1' },
                ],
            });
        cores++;
        return new Response('data');
    });
    const scenes = createScenes(launch);
    const previous = scenes.start(scenes.initial);
    const signal = await pending.promise;
    const next = scenes.start({ point: '3' });
    await expect(previous.ready).rejects.toMatchObject({ name: 'AbortError' });
    expect(signal.aborted).toBe(true);
    expect((await next.ready)?.target.id).toBe('3');
    expect(cores).toBe(1);
});
