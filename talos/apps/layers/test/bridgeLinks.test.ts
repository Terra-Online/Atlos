import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeLinks } from '../scripts/region/bridge-links.mjs';
import { transformPoint, trsMatrix, unityEulerQuaternion } from '../../../.cache/noclip/packages/formats/src/unity/transform.ts';

const level = 'map02_lv011';
const model = { position: [10, 20, 30], rotation: [0, 0, 0], scale: [1, 1, 1] };

function rainbowDeck(length: number, rotation: number[], scale: number[]) {
    const placement = { ...model, rotation, scale };
    const matrix = trsMatrix(placement.position, unityEulerQuaternion(rotation), scale);
    const deck = [[0, .2, -1], [length, .2, -1], [length, .2, 1], [0, .2, 1], [length / 2, .2, 0]];
    const support = {
        id: 'rainbow-bridge/77', level, template: `int_rainbow_mushroom_${length}m`,
        pose: 'connected-effect-deck',
        positions: deck.flatMap((point) => transformPoint(matrix, point)),
        indices: [0, 4, 1, 1, 4, 2, 2, 4, 3, 3, 4, 0],
        parts: [{ path: `Effects/Prefabs/P_fxint_l_map02_lv011_rainbowbridge_${length}m_801.prefab`, model: placement }],
    };
    return { support, record: { id: support.id, category: 'bridge-deck' } };
}

const rainbowCases = [
    { length: 15, rotation: [0, 0, 0], scale: [1, 1, 1], near: [10, 20.52, 23.95], far: [10, 20.52, 38.45] },
    { length: 25, rotation: [0, 90, 0], scale: [1, 1, 1], near: [-.5, 20.52, 30], far: [24, 20.52, 30] },
    {
        length: 35, rotation: [20, 45, 15], scale: [1.25, .8, 1.5],
        // Includes the projected deck samples' heights and the global display lift.
        near: [-3.947298262, 24.911056658, 13.205528077],
        far: [27.768735028, 14.069384982, 50.861877757],
    },
];

for (const { length, rotation, scale, near, far } of rainbowCases) {
    test(`applies the ${length} m Rainbow Bridge child mount in entity space`, () => {
        const { support, record } = rainbowDeck(length, rotation, scale);
        const links = bridgeLinks(level, { staticSupports: [support], structuralObjects: [record] }, []);
        assert.equal(links.length, 1);
        const [bridge] = links;
        assert.equal(bridge.id, 'rainbow-bridge/77');
        assert.equal(bridge.kind, 'rainbowBridge');
        for (const [actual, expected] of [[bridge.positions.at(-1), near], [bridge.positions[0], far]]) {
            actual.forEach((value: number, i: number) => assert.ok(Math.abs(value - expected[i]) < 1e-8,
                `expected endpoint ${expected}, got ${actual}`));
        }
    });
}

test('exports only the synthetic deck when it is paired with its mushroom body', () => {
    const { support, record } = rainbowDeck(15, model.rotation, model.scale);
    const body = {
        ...support, id: '77', pose: 'int_rainbow_mushroom_15m_postmodel:state 1 away',
        parts: [{ path: 'int_rainbow_mushroom_15m_postmodel.prefab', model }],
    };
    const links = bridgeLinks(level, {
        staticSupports: [body, support], structuralObjects: [{ id: body.id, category: 'support' }, record],
    }, []);
    assert.deepEqual(links.map(({ id, kind }) => ({ id, kind })), [{ id: support.id, kind: 'rainbowBridge' }]);
});

test('exports the lowered deck rather than tracing a raised drawbridge collider', () => {
    const support = {
        id: 'drawbridge', level: 'wuling', template: 'int_bridge_wuling',
        pose: 'int_bridge_wuling_102_postmodel:state 0 away',
        parts: [{ path: 'int_bridge_wuling_102_postmodel.prefab',
            model: { position: [10, 20, 30], rotation: [0, 0, 0], scale: [1, 1, 1] } }],
    };
    const [bridge] = bridgeLinks('wuling', { staticSupports: [support] }, []);
    assert.equal(bridge.kind, 'bridge');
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
    assert.equal(bridge.kind, 'bridge');
    assert.ok(Math.abs(bridge.positions[1][0] - 28) < 1e-8);
    assert.ok(Math.abs(bridge.positions[1][2]) < 1e-8);
});

test('keeps the 24 m Wuling bridge on its local Z axis for both sources', () => {
    const support = {
        id: '24', level, template: 'int_bridge_wuling_24m', pose: 'activated',
        parts: [{ path: 'int_bridge_wuling_24m_postmodel.prefab', model }],
    };
    const row = {
        levelLogicId: 24, entityDataIdKey: 'int_bridge_wuling_24m',
        position: { x: 10, y: 20, z: 30 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 },
    };
    const expected = [{ id: '24', kind: 'bridge', positions: [[13.14, 20.29, 30], [13.14, 20.29, 54]] }];
    assert.deepEqual(bridgeLinks(level, { staticSupports: [support] }, [row]), expected);
    assert.deepEqual(bridgeLinks(level, undefined, [row]), expected);
});
