import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeLinks } from '../bridge-links.mjs';

test('exports the lowered deck rather than tracing a raised drawbridge collider', () => {
    const support = {
        id: 'drawbridge', level: 'wuling', template: 'int_bridge_wuling',
        pose: 'int_bridge_wuling_102_postmodel:state 0 away',
        parts: [{ path: 'int_bridge_wuling_102_postmodel.prefab',
            model: { position: [10, 20, 30], rotation: [0, 0, 0], scale: [1, 1, 1] } }],
    };
    const [bridge] = bridgeLinks('wuling', { staticSupports: [support] }, []);
    const [start, end] = bridge.positions;
    assert.equal(start[2], 30.5);
    assert.equal(end[2], 44.5);
    assert.ok(end[1] < start[1], 'the activated 102-degree variant slopes down from the hinge');
});

test('extends an indoor telescopic bridge by its authored number of pieces without an outdoor export', () => {
    const row = {
        levelLogicId: 7, entityDataIdKey: 'int_telescopic',
        position: { x: 0, y: 10, z: 0 }, rotation: { x: 0, y: 90, z: 0 }, scale: { x: 1, y: 1, z: 1 },
        properties: [{ key: 'pieces', value: { valueArray: [{ valueBit64: 7 }] } }],
    };
    const [bridge] = bridgeLinks('indoors', undefined, [row]);
    assert.equal(bridge.id, '7');
    assert.ok(Math.abs(bridge.positions[1][0] - 28) < 1e-8);
    assert.ok(Math.abs(bridge.positions[1][2]) < 1e-8);
});
