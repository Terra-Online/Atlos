import { expect, it } from 'vitest';
import { world } from '@/locale/data/ui/en-US.json';
import { world as chinese } from '@/locale/data/ui/zh-CN.json';
import { world as german } from '@/locale/data/ui/de-DE.json';
import { matches, preset, sections } from './graphics';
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
    const exposure = de.find((row) => row.title === german.graphics.exposure);
    expect(
        exposure?.steps.find(([, patch]) => patch.exposure === 0.5)?.[0],
    ).toContain('+0,5');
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
        expect(matches({ ...patch, exposure: -1 }, patch)).toBe(false);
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
    });
});
