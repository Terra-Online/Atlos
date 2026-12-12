import { expect, it } from 'vitest';
import { parseTrack, saveTrack, type Track } from './library';

const track: Track = {
    id: 'saved-track',
    name: '升空',
    scene: 'map01',
    anchors: [
        {
            position: [1, 2, 3],
            yaw: -1.2,
            pitch: Math.PI / 2,
            fovY: 0.8,
            segment: { path: 'line', duration: 0.0002, easing: 'linear' },
        },
        {
            position: [1, 4, 3],
            yaw: 3,
            pitch: 0.7,
            fovY: 1.5,
            segment: {
                path: 'orbit',
                duration: 6,
                easing: 'smooth',
                center: [0, 0, 0],
                turns: -2,
                lookAt: true,
            },
        },
    ],
};

it('preserves recorded timing and orbit settings but never reuses an imported ID', () => {
    const json = JSON.stringify(track);
    const copy = parseTrack(json, track.scene);
    expect(copy.id).not.toBe(track.id);
    expect(parseTrack(json, track.scene).id).not.toBe(copy.id);
    expect(copy).toEqual({ ...track, id: copy.id });
});

it('rejects invalid files, unrelated scenes and empty tracks', async () => {
    expect(() => parseTrack('{', track.scene)).toThrow(/JSON/);
    expect(() => parseTrack(JSON.stringify(track), 'map02')).toThrow(/场景/);
    await expect(saveTrack({ ...track, anchors: [] })).rejects.toThrow(/锚点/);
});

it('round-trips an optional tolerance without silently enabling it for older takes', () => {
    const parse = (tolerance?: unknown) =>
        parseTrack(JSON.stringify({ ...track, tolerance }), track.scene);
    expect(parse().tolerance).toBeUndefined();
    expect(parse(0).tolerance).toBe(0);
    expect(parse(1.6).tolerance).toBe(1.6);
    for (const invalid of [-1, 21, '2', null])
        expect(() => parse(invalid)).toThrow(/容差/);
});

it('checks every pose and segment before loading a track', () => {
    const [first, second] = track.anchors;
    const invalid = (patch: object) =>
        parseTrack(
            JSON.stringify({
                ...track,
                anchors: [first, { ...second, ...patch }],
            }),
            track.scene,
        );
    for (const patch of [
        { position: [0, 1] },
        { fovY: 0 },
        { pitch: Math.PI },
        { yaw: null },
    ])
        expect(() => invalid(patch)).toThrow(/参数/);
    for (const patch of [
        { duration: 0 },
        { path: 'unknown' },
        { easing: ['smooth'] },
        { turns: 1.5 },
        { center: [1, '2', 3] },
        { control: [0, 0, 1e7] },
        { lookAt: 'false' },
    ])
        expect(() =>
            invalid({ segment: { ...second.segment, ...patch } }),
        ).toThrow(/参数/);
});
