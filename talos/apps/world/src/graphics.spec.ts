import { expect, it } from 'vitest';
import { world } from '@/locale/data/ui/en-US.json';
import { matches, preset, sections } from './graphics';
import { displayOptions } from './view-storage';

const rows = sections(world.graphics).flatMap((group) => group.rows);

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
