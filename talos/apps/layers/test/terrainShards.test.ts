import assert from 'node:assert/strict';
import { test } from 'node:test';
import { terrainShards, unprotectedShards } from '../terrain-shards.mjs';

function triangle(x: number, y: number, z: number, width = 0.4) {
    return [[x, y, z], [x + width, y, z], [x, y, z + width]];
}

test('finds small detached patches from source topology across the displayed floors', () => {
    const ground = [[0, 0, 0], [4, 0.25, 0], [0, 0, 4]];
    const floorLedge = [[4, 0.25, 0], [4.4, 0.3, 0], [4, 0.3, 0.4]];
    const seam = triangle(4.5, 0.3, 0);
    const nearbyStep = triangle(0, 0.4, 4.2);
    const stackedDebris = triangle(0, 2, 4.2);
    const narrowBridge = [[0, 0, 8], [0.2, 0, 8], [0.2, 0, 11]];
    const debris = triangle(6, 4, 6);
    const faces = [ground, floorLedge, seam, nearbyStep, stackedDebris, narrowBridge, debris]
        .map((vertices, i) => ({ id: String(i), vertices }));
    const shards = terrainShards(faces, () => 'level', [{ from: '1', to: '2' }]);

    assert.deepEqual([...shards.keys()], [stackedDebris, debris]);
});

test('keeps small components split across levels or with a portal outside the export', () => {
    const inside = triangle(0, 1, 0);
    const across = triangle(0.4, 1, 0);
    const portal = triangle(6, 1, 6);
    const border = triangle(8, 1, 8);
    const faces = [
        { vertices: inside }, { vertices: across }, { vertices: portal, id: 'portal' }, { vertices: border, border: true },
    ];
    const shards = terrainShards(faces, (vertices: number[][]) => vertices === across ? 'neighbour' : 'level',
        [{ from: 'portal', to: 'missing' }]);

    assert.equal(shards.size, 0);
});

test('keeps authored anchors and supported patches without keeping an unrelated stacked shard', () => {
    const landing = triangle(0, 12, 0);
    const upperDebris = triangle(0, 16, 0);
    const supported = triangle(6, 4, 6);
    const faces = [landing, upperDebris, supported];
    const shards = terrainShards(faces.map((vertices) => ({ vertices })), () => 'level');
    const hidden = unprotectedShards(faces, shards, [[0.2, 12.9, 0.2]],
        [{ min: [5.8, 3.5, 5.8], max: [6.5, 3.9, 6.5] }]);

    assert.deepEqual([...hidden], [shards.get(upperDebris)]);
});
