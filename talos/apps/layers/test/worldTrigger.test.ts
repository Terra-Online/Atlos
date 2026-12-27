import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BufferGeometry, Float32BufferAttribute, Matrix4, Raycaster, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { createWorldTrigger } from '../src/scene/world/worldTrigger.ts';
import { setGlobal } from './importModule.ts';

function rectangles(rects: [number, number, number, number][], height?: number) {
    const geometry = new BufferGeometry();
    const positions: number[] = [], indices: number[] = [];
    for (const [x0, z0, x1, z1] of rects) {
        const i = positions.length / 3;
        const y0 = height ?? x0 / 10, y1 = height ?? x1 / 10;
        positions.push(x0, y0, z0, x1, y1, z0, x0, y0, z1, x1, y1, z1);
        indices.push(i, i + 2, i + 1, i + 1, i + 2, i + 3);
    }
    return geometry.setAttribute('position', new Float32BufferAttribute(positions, 3)).setIndex(indices);
}

const down = (x: number, z: number, far = Infinity) =>
    new Raycaster(new Vector3(x, 100, z), new Vector3(0, -1, 0), 0, far);

test('closes a 160-unit open bay and fills a large enclosed hole without an exterior halo', () => {
    const trigger = createWorldTrigger();
    trigger.register('ring', 'board', rectangles([
        [0, 0, 400, 32], [0, 368, 400, 400], [0, 32, 32, 368], [368, 32, 400, 368],
        [0, 400, 120, 560], [280, 400, 400, 560],
    ]), new Matrix4());
    trigger.flush();
    assert.equal(trigger.pick(down(200, 200)), 'ring', 'enclosed 336-unit hole');
    assert.equal(trigger.pick(down(200, 470)), 'ring', 'open bay');
    assert.equal(trigger.pick(down(200, 576)), undefined, 'beyond the mouth');
    assert.equal(trigger.pick(down(-16, 200)), undefined, 'outside footprint');
    trigger.dispose();
});

test('retains open bays wider than the closing diameter and keeps separate boards independent', () => {
    const trigger = createWorldTrigger();
    trigger.register('wide', 'main', rectangles([[0, 0, 360, 80], [0, 80, 40, 280], [320, 80, 360, 280]]), new Matrix4());
    trigger.register('separate', 'side', rectangles([[40, 300, 320, 360]]), new Matrix4());
    trigger.flush();
    assert.equal(trigger.pick(down(180, 200)), undefined, '280-unit mouth stays open');
    assert.equal(trigger.pick(down(180, 330)), 'separate');
    trigger.dispose();
});

test('assigns closed cells to their nearest occupied neighbor and inherits its elevation', () => {
    const trigger = createWorldTrigger();
    trigger.register('left', 'board', rectangles([[0, 0, 96, 320]], 0), new Matrix4());
    trigger.register('right', 'board', rectangles([[208, 0, 304, 320]], 40), new Matrix4());
    trigger.flush();
    assert.equal(trigger.pick(down(136, 160)), 'left');
    assert.equal(trigger.pick(down(136, 160, 80)), undefined);
    assert.equal(trigger.pick(down(168, 160, 80)), 'right');
    assert.equal(trigger.pick(down(152, 336)), undefined);
    trigger.dispose();
});

test('closes a ten-unit entrance before filling the courtyard it enclosed', () => {
    const trigger = createWorldTrigger();
    trigger.register('courtyard', 'board', rectangles([
        [0, 0, 43, 16], [53, 0, 96, 16], [0, 80, 96, 96], [0, 16, 16, 80], [80, 16, 96, 80],
    ]), new Matrix4());
    trigger.flush();
    assert.equal(trigger.pick(down(48, 8)), 'courtyard');
    assert.equal(trigger.pick(down(48, 48)), 'courtyard');
    assert.equal(trigger.pick(down(48, -16)), undefined);
    trigger.dispose();
});

test('nearby decks retain a cliff break and cannot intercept an oblique ray between them', () => {
    const trigger = createWorldTrigger();
    trigger.register('low', 'board', rectangles([[0, 0, 48, 64]], 0), new Matrix4());
    trigger.register('high', 'board', rectangles([[48, 0, 96, 64]], 80), new Matrix4());
    trigger.flush();
    const ray = new Raycaster(new Vector3(36, 24, 24), new Vector3(1, .12, 0).normalize());
    assert.equal(trigger.pick(ray), undefined, 'the ray goes over the low deck and under the high one');
    assert.equal(trigger.pick(down(24, 24)), 'low');
    assert.equal(trigger.pick(down(72, 24)), 'high');
    trigger.dispose();
});

test('a sparse thin strip covers cells even when neither row of centers crosses it', () => {
    const trigger = createWorldTrigger();
    trigger.register('anchor', 'board', rectangles([[0, 0, 8, 2]], 0), new Matrix4());
    trigger.register('strip', 'board', rectangles([[0, 3, 340, 5]], 20), new Matrix4());
    trigger.flush();
    assert.equal(trigger.pick(down(170, 4)), 'strip');
    assert.equal(trigger.pick(down(170, 20)), undefined);
    trigger.dispose();
});

test('a thin strip merged into a dense owner still has trigger coverage at its midpoint', () => {
    const width = 92, depth = 91;
    const positions: number[] = [], indices: number[] = [];
    for (let z = 0; z < depth; z++) {
        for (let x = 0; x < width; x++) {
            positions.push(x, 0, z);
            if (x + 1 === width || z + 1 === depth) continue;
            const a = z * width + x;
            indices.push(a, a + width, a + 1, a + 1, a + width, a + width + 1);
        }
    }
    const strip = rectangles([[240, 3, 580, 5]], 20);
    positions.push(...strip.getAttribute('position').array);
    for (const index of strip.index!.array) indices.push(width * depth + index);
    const merged = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(positions, 3)).setIndex(indices);
    const trigger = createWorldTrigger();
    trigger.register('merged', 'board', merged, new Matrix4());
    try {
        trigger.flush();
        assert.equal(trigger.has('merged'), true, 'the dense slab already publishes this owner');
        assert.equal(trigger.pick(down(40, 40)), 'merged');
        assert.equal(trigger.pick(down(410, 4)), 'merged', 'the 340 × 2 strip falls between grid-row centers');
    } finally {
        trigger.dispose();
        strip.dispose();
        merged.dispose();
    }
});

test('readiness drops owners absent from the published trigger mesh', () => {
    const trigger = createWorldTrigger();
    trigger.register('old', 'board', rectangles([[0, 0, 64, 64]], 0), new Matrix4());
    trigger.flush();
    assert.equal(trigger.has('old'), true);
    trigger.register('new', 'board', rectangles([[0, 0, 64, 64]], 20), new Matrix4());
    trigger.flush();
    assert.equal(trigger.has('old'), false);
    assert.equal(trigger.has('new'), true);
    assert.equal(trigger.pick(down(32, 32)), 'new');
    trigger.dispose();
});

test('an overview can reclaim a completed trigger only for the same owners, geometry and placements', (t) => {
    const cast = t.mock.method(MeshBVH.prototype, 'raycastFirst', MeshBVH.prototype.raycastFirst);
    const geometry = rectangles([[0, 0, 64, 64]]);
    const origin = new Matrix4();
    const offset = new Matrix4().makeTranslation(256, 0, 0);
    const initial = createWorldTrigger();
    initial.register('west', 'board', geometry, origin);
    initial.register('east', 'board', geometry, offset);
    initial.flush();
    assert.equal(initial.pick(down(32, 32)), 'west');
    const again = createWorldTrigger(undefined, initial.dispose(true));
    again.register('east', 'board', geometry, offset);
    again.register('west', 'board', geometry, origin);
    again.flush();
    assert.equal(again.pick(down(288, 32)), 'east');
    assert.equal(cast.mock.calls[0].this, cast.mock.calls[1].this);
    const moved = createWorldTrigger(undefined, again.dispose(true));
    moved.register('west', 'board', geometry, offset);
    moved.register('east', 'board', geometry, origin);
    moved.flush();
    assert.equal(moved.pick(down(32, 32)), 'east');
    assert.notEqual(cast.mock.calls[0].this, cast.mock.calls[2].this);
    moved.register('north', 'board', geometry, new Matrix4().makeTranslation(0, 0, -200));
    assert.equal(moved.dispose(true).size, 0, 'a pending replacement invalidates the last complete board');
});

test('idle rebuilds yield between boards and keep pending replacements unready', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let next = 0;
    const idle = new Map<number, () => void>();
    setGlobal(t, 'requestIdleCallback', (callback: () => void) => {
        idle.set(++next, callback);
        return next;
    });
    setGlobal(t, 'cancelIdleCallback', (id: number) => idle.delete(id));
    const rebuild = t.mock.fn();
    const trigger = createWorldTrigger(rebuild);
    const source = rectangles([[0, 0, 64, 64]]);
    const identity = new Matrix4();
    trigger.register('east', 'east', source, identity);
    trigger.flush();
    trigger.register('west', 'west', source, identity);
    trigger.register('east', 'east', source, new Matrix4().makeTranslation(160, 0, 0));
    t.mock.timers.tick(80);
    const [id, buildWest] = [...idle][0];
    idle.delete(id);
    buildWest();
    assert.equal(rebuild.mock.callCount(), 2);
    assert.equal(trigger.has('west'), true);
    assert.equal(trigger.has('east'), false);
    assert.equal(trigger.pick(down(180, 24)), undefined);
    assert.equal(idle.size, 1);
    const [eastId, buildEast] = [...idle][0];
    idle.delete(eastId);
    buildEast();
    assert.equal(rebuild.mock.callCount(), 3);
    assert.equal(trigger.has('east'), true);
    assert.equal(trigger.pick(down(180, 24)), 'east');
    assert.equal(idle.size, 0);
    trigger.dispose();
});

test('coalesces streamed registrations and picks only the last complete BVH until the next build', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const rebuild = t.mock.fn();
    const trigger = createWorldTrigger(rebuild);
    const raycast = t.mock.method(MeshBVH.prototype, 'raycastFirst', MeshBVH.prototype.raycastFirst);
    trigger.register('area', 'board', rectangles([[0, 0, 64, 64]]), new Matrix4());
    assert.equal(trigger.pick(down(24, 24)), undefined, 'picking cannot build the first BVH');
    assert.equal(raycast.mock.callCount(), 0);
    t.mock.timers.tick(80);
    assert.equal(trigger.pick(down(24, 24)), 'area');
    assert.equal(trigger.pick(down(24, 24, 80)), undefined);
    assert.equal(raycast.mock.calls[0].this, raycast.mock.calls[1].this);
    trigger.register('area', 'board', rectangles([[0, 0, 64, 64]]), new Matrix4().makeTranslation(128, 40, 0));
    t.mock.timers.tick(50);
    trigger.register('area', 'board', rectangles([[0, 0, 64, 64]]), new Matrix4().makeTranslation(256, 40, 0));
    t.mock.timers.tick(79);
    assert.equal(rebuild.mock.callCount(), 1);
    assert.equal(trigger.pick(down(24, 24)), 'area', 'the old surface remains available while the replacement waits');
    assert.equal(raycast.mock.calls[0].this, raycast.mock.calls[2].this);
    t.mock.timers.tick(1);
    assert.equal(rebuild.mock.callCount(), 2);
    assert.equal(trigger.pick(down(24, 24)), undefined);
    assert.equal(trigger.pick(down(280, 24, 80)), 'area');
    assert.notEqual(raycast.mock.calls[0].this, raycast.mock.calls[3].this);
    trigger.dispose();
    assert.equal(trigger.pick(down(280, 24)), undefined);
});

test('defers paused builds, rasterizes a sparse triangle and preserves the input buffers without a worker', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const worker = t.mock.fn();
    setGlobal(t, 'Worker', worker);
    const rebuild = t.mock.fn();
    const trigger = createWorldTrigger(rebuild);
    const source = new BufferGeometry().setAttribute('position', new Float32BufferAttribute([
        0, 0, 0, 512, 32, 0, 0, 0, 512,
    ], 3)).setIndex([0, 1, 2]);
    const positions = source.getAttribute('position').array;
    trigger.setPaused(true);
    trigger.register('region', 'board', source, new Matrix4().makeTranslation(72, 25, 0));
    trigger.complete();
    t.mock.timers.tick(500);
    assert.equal(rebuild.mock.callCount(), 0);
    assert.equal(trigger.has('region'), false);
    assert.equal(trigger.pick(down(200, 128)), undefined);
    trigger.setPaused(false);
    t.mock.timers.tick(80);
    assert.equal(rebuild.mock.callCount(), 1);
    assert.equal(trigger.has('region'), true);
    assert.equal(trigger.pick(down(200, 128, 80)), 'region');
    assert.equal(trigger.pick(down(472, 400)), undefined);
    assert.equal(worker.mock.callCount(), 0);
    assert.equal(source.getAttribute('position').array, positions);
    assert.deepEqual(Array.from(source.index!.array), [0, 1, 2]);
    trigger.dispose();
});
