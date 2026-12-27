import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Mesh, PlaneGeometry, Ray, Vector3, type BufferGeometry } from 'three';
import type { MeshBVH } from 'three-mesh-bvh';
import { createFloorQueries } from '../src/scene/region/terrainOcclusion.ts';
import { setGlobal } from './importModule.ts';

test('a pick finishes a shared floor warmup after another owner cancels, retaining support face indices', (t) => {
    const idle = new Map<number, () => void>();
    let id = 0;
    setGlobal(t, 'requestIdleCallback', (callback: () => void) => {
        idle.set(++id, callback);
        return id;
    });
    setGlobal(t, 'cancelIdleCallback', (id: number) => idle.delete(id));
    const step = () => {
        const next = idle.entries().next();
        assert(!next.done);
        const [key, callback] = next.value;
        idle.delete(key);
        callback();
    };

    const geometry = new PlaneGeometry(60, 60, 320, 320).rotateX(-Math.PI / 2);
    const original = geometry.index!.array.slice();
    const mesh = new Mesh(geometry);
    // Only the first half of the rows is walkable. The rest must still occlude.
    mesh.userData.trackerSupportIndexCount = original.length / 2;
    const trees = new WeakMap<BufferGeometry, MeshBVH>();
    const a = createFloorQueries([mesh], trees);
    const b = createFloorQueries([mesh], trees);
    t.after(() => { a.dispose(); b.dispose(); geometry.dispose(); mesh.material.dispose(); });
    const stop = a.warm([geometry]);
    b.warm([geometry, geometry]);
    step();
    step();
    stop();
    stop();
    step();
    assert.equal(trees.has(geometry), false, 'partial trees must not be shared as complete');

    const down = (x: number, z: number) => new Ray(new Vector3(x, 10, z), new Vector3(0, -1, 0));
    let calls = 0;
    const hit = a.sight(down(28, 28), 0, 20, () => ++calls === 1).next();
    assert(hit.done && hit.value?.object === mesh);
    const ready = trees.get(geometry);
    assert(ready);
    step();
    assert.equal(idle.size, 0);
    assert.equal(trees.get(geometry), ready);
    assert.deepEqual(geometry.index!.array, original);
    for (const x of [-25, -10, 0, 10, 25]) {
        for (const z of [-23, 23]) {
            const ray = down(x, z);
            assert.equal(b.first(ray, 0, 20, 'annotation')?.object, mesh);
            const support = b.support(ray, 0, 20).next();
            assert(support.done);
            assert.equal(support.value?.object, z < 0 ? mesh : undefined);
        }
    }
});
