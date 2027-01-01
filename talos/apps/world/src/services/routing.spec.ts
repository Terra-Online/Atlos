// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { routing } from './routing';
import { transport } from './transport';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

it('plays the verified trajectory up to the airborne hit, keeping the marker separate', async () => {
    vi.stubEnv('VITE_WORLD_GANGLIA_URL', 'http://127.0.0.1:5177');
    const target = {
        release: 'world',
        scene: 'map01',
        level: 'map01_lv002',
        point: 'coin',
        state: 'fully-enabled' as const,
        generation: 'g',
        buildGuid: 'b',
        contentHash: 'h',
    };
    const segments = [
        {
            mode: 'walk',
            points: [
                [0, 0, 0],
                [3, 0, 0],
            ],
            times: [0, 1],
        },
        {
            mode: 'jump',
            points: [
                [3, 0, 0],
                [6, 4, 0],
            ],
            times: [0, 0.8],
        },
    ];
    vi.spyOn(transport, 'fetch').mockResolvedValue(
        Response.json({
            status: 'solved',
            solver: 'indexed',
            target,
            plan: { start: 'tp' },
            query: { goal: [6, 4.35, 0] },
            replay: {
                status: 'valid',
                cost: 1.8,
                arrival: { id: 'tp', cost: 0 },
                steps: [{ contact: 'ground' }, { contact: 'air' }],
                segments,
            },
        }),
    );
    const result = await routing
        .nearest(
            { ...target, x: '6', y: '4.7', z: '0' },
            new AbortController().signal,
        )
        .next();
    expect(result.value).toMatchObject({
        status: 'candidate',
        route: {
            points: [
                [0, 0, 0],
                [3, 0, 0],
                [6, 4, 0],
            ],
            goalHit: { segment: 1, time: 0.8, position: [6, 4, 0] },
            length: 8,
            cost: 1.8,
            segments,
        },
        markers: [{ position: [0, 0, 0] }, { position: [6, 4.7, 0] }],
    });
});

it('leaves the managed endpoint disabled outside World development', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_WORLD_GANGLIA_URL', 'http://127.0.0.1:5177');
    const fetch = vi
        .spyOn(transport, 'fetch')
        .mockResolvedValue(
            Response.json({ status: 'unavailable', message: 'No local route' }),
        );
    const result = await routing
        .nearest(
            {
                release: 'release',
                scene: 'map01',
                generation: 'g',
                level: 'lv1',
                point: '1',
                state: 'fully-enabled',
                buildGuid: 'b',
                contentHash: 'h',
                x: '1',
                y: '0',
                z: '0',
            },
            new AbortController().signal,
        )
        .next();
    expect(fetch.mock.calls[0][1]).toMatch(/^\/__routes\/nearest/);
    expect(result.value).toMatchObject({ status: 'unavailable' });
});
