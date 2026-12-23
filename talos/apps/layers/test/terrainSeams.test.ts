import assert from 'node:assert/strict';
import { test } from 'node:test';
import { separateTerrain } from '../scripts/region/terrain-seams.mjs';

const face = (id: string, native: string, level: string, x: number, y: number, width: number) => ({
    id, native, level, vertices: [[x, y, 0], [x + width, y, 0], [x, y, width]],
});

function separate(faces: ReturnType<typeof face>[], portals: { from: string; to: string }[], anchors = new Map()) {
    const byVertices = new Map(faces.map((face) => [face.vertices, face]));
    const owners = new Map<string, string>();
    separateTerrain(faces, portals, (vertices: number[][]) => byVertices.get(vertices)?.native,
        (vertices: number[][], append: (level: string, polygon: number[][]) => void) => {
            append(byVertices.get(vertices)!.level, vertices);
        }, anchors, (owner: string, vertices: number[][], { id }: { id: string }) => {
            assert.strictEqual(vertices, faces.find((face) => face.id === id)?.vertices);
            assert.equal(owners.has(id), false);
            owners.set(id, owner);
        });
    return owners;
}

test('returns unsupported transferred terrain and follows a native portal off a small border platform', () => {
    const faces = [face('main-a', 'a', 'a', 0, 0, 20), face('main-b', 'b', 'b', 80, 20, 20),
        face('island', 'b', 'a', 66, 30, 2), face('strip', 'a', 'a', 76, 18, 2)];
    const owners = separate(faces, [{ from: 'strip', to: 'main-b' }]);
    assert.deepEqual([...owners], [['main-a', 'a'], ['main-b', 'b'], ['island', 'b'], ['strip', 'b']]);
});

test('keeps ledges near native support and small components with authored anchors', () => {
    const faces = [face('main-a', 'a', 'a', 0, 0, 20), face('main-b', 'b', 'b', 80, 0, 20),
        face('step', 'b', 'a', 0, -5, 1), face('marked', 'b', 'a', 45, 0, 1)];
    const owners = separate(faces, [], new Map([['a', [[45, 0, 0]]]]));
    assert.deepEqual([...owners], [['main-a', 'a'], ['main-b', 'b'], ['step', 'a'], ['marked', 'a']]);
});

test('prefers the native portal endpoint over contact with a transferred patch', () => {
    const faces = [face('main-a', 'a', 'a', 0, 0, 20), face('main-b', 'b', 'b', 80, 0, 20),
        face('main-c', 'c', 'c', 200, 0, 20), face('island', 'a', 'a', 46, 1, 4),
        face('clipped', 'a', 'c', 48, 2, 2)];
    const owners = separate(faces, [{ from: 'island', to: 'main-b' }, { from: 'island', to: 'clipped' }],
        new Map([['c', [[48, 2, 0]]]]));
    assert.equal(owners.get('island'), 'b');
    assert.equal(owners.get('clipped'), 'c');
});
