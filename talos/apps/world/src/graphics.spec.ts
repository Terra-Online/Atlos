import { expect, it } from 'vitest';
import { world } from '@/locale/data/ui/en-US.json';
import { world as chinese } from '@/locale/data/ui/zh-CN.json';
import { world as german } from '@/locale/data/ui/de-DE.json';
import { exposureFormat, matches, preset, sections } from './graphics';
import { displayOptions } from './view-storage';

const rows = sections(world.graphics, 'en-US').flatMap((group) => group.rows);

it('localizes distances and fractional exposure without changing the selected graphics values', () => {
    const zh = sections(chinese.graphics, 'zh-CN').flatMap(
        (group) => group.rows,
    );
    const de = sections(german.graphics, 'de-DE').flatMap(
        (group) => group.rows,
    );
    expect(
        zh
            .find((row) => row.title === chinese.graphics.detail)
            ?.steps.at(-1)?.[0],
    ).toContain('米');
    expect(exposureFormat('de-DE').format(0.57)).toBe('+0,57');
    expect(exposureFormat('zh-CN').format(0)).toBe('0.00');
    expect(exposureFormat('en-US').format(-4)).toBe('-4.00');
    expect(exposureFormat('en-US').format(4)).toBe('+4.00');
    for (const index of [0, 1, 2]) {
        expect(preset(zh, index)).toEqual(preset(rows, index));
        expect(preset(de, index)).toEqual(preset(rows, index));
    }
});

it('applies each preset without changing camera, scene or progression and recognizes custom mixes', () => {
    const high = preset(rows, 2);
    for (const i of [0, 1, 2]) {
        const patch = preset(rows, i);
        expect(displayOptions(patch, high)).toEqual(patch);
        expect(patch).not.toHaveProperty('environmentPin');
        expect(patch).not.toHaveProperty('streamAreas');
        expect(patch).not.toHaveProperty('focusDistance');
        for (const row of rows) {
            expect(
                row.steps.filter(([, step]) => matches(patch, step)),
            ).toHaveLength(1);
        }
        // Exposure is a camera setting, independent of the quality level.
        expect(patch).not.toHaveProperty('exposure');
        expect(matches({ ...patch, exposure: -1.23 }, patch)).toBe(true);
        expect(matches({ ...patch, heightFog: !patch.heightFog }, patch)).toBe(
            false,
        );
    }
    expect(preset(rows, 1)).toMatchObject({
        antialiasing: true,
        fastAntialiasing: true,
        shadows: true,
        localShadows: false,
    });
    expect(high).toMatchObject({
        renderScale: 1,
        maxTexels: 0,
        fastAntialiasing: false,
        localShadows: true,
        fastReflections: false,
        heightFog: true,
        flowNoise: true,
        atmosphereFog: true,
        foliageDensity: 1,
        terrainSplat: true,
    });
});
it('changes each fog effect independently and restores fractional EV', () => {
    const high = preset(rows, 2);
    for (const key of ['heightFog', 'flowNoise', 'atmosphereFog'] as const) {
        const row = rows.find((item) => item.title === world.graphics[key]);
        expect(row?.steps.map(([, patch]) => patch)).toEqual([
            { [key]: false },
            { [key]: true },
        ]);
    }
    const defaults = { ...high, exposure: 0 };
    expect(displayOptions({ exposure: -0.37 }, defaults)).toEqual({
        exposure: -0.37,
    });
    expect(displayOptions({ exposure: 4.01 }, defaults)).toEqual({});
});
