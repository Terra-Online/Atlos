import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildWorldRelief } from '../src/scene/world/worldRelief.ts';

test('models the upper surface of stacked terrain and preserves broad gaps', () => {
    const top = buildWorldRelief({
        positions: new Float32Array([
            0, 2, 0, 44, 2, 0, 0, 2, 44,
            0, 40, 0, 44, 40, 0, 0, 40, 44,
            220, 40, 0, 264, 40, 0, 220, 40, 44,
        ]),
        indices: new Uint32Array([0, 2, 1, 3, 5, 4, 6, 8, 7]),
    }, { min: [0, 2, 0], max: [264, 40, 44] });

    assert.ok(top.indices.length > 9);
    for (let i = 0; i < top.positions.length; i += 3) {
        const [x, y] = top.positions.slice(i, i + 2);
        assert.ok(x < 88 || x >= 198, 'the display surface must not connect distant landforms');
        assert.ok(y === 40 || y === 19, 'only the upper terrain and its display rim should be present');
    }
});
