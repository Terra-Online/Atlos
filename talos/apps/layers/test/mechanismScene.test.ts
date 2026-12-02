import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DoubleSide, FrontSide, Group, Mesh, Vector3 } from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import * as floorMesh from '../src/scene/region/floorMesh.ts';
import * as landmarkMaterial from '../src/scene/elements/landmarkMaterial.ts';
import * as mechanismPath from '../src/scene/elements/mechanismPath.ts';
import type { Mechanism, Position, Region } from '../src/model/region.ts';
const boardModel = {
    vertices: [0, 0, 0, 1, 0, 0, 1, 0.5, 1, 0, 0.5, 1],
    normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
    indices: [0, 1, 2, 0, 2, 3],
};
import { importModule } from './importModule.ts';

test('boards share a shaded deck and keep playback, floor focus, slices and paths independent', async (t) => {
    const elevation = await importModule(t, new URL('../src/model/elevationCursor.ts', import.meta.url), {
        '@/store/layer': { getLayerByTier: () => undefined },
        '@/services/map/core/canvas/canvasMarkerMotion': { curves: {} },
    });
    const { createMechanismLayer } = await importModule(t, new URL('../src/scene/elements/mechanismScene.ts', import.meta.url), {
        '../../model/elevationCursor': elevation, '../region/floorMesh': floorMesh, './landmarkMaterial': landmarkMaterial,
        './mechanismPath': mechanismPath,
    }) as typeof import('../src/scene/elements/mechanismScene.ts');
    const board = {
        id: 'board', kind: 'board', path: [[0, 20, 0], [10, 20, 0]], floors: [31], rate: 5, mode: 'return',
        body: { model: 'board', scale: [1, 2, 1], rotation: [0, 90, 0] },
    } satisfies Mechanism;
    const fallback = {
        id: 'fallback', kind: 'board', path: [[0, 40, 0], [0, 40, 10]], floors: [35], rate: 5, mode: 'loop',
        vertices: [0, 0, 0, 1, 0, 0, 0, 0, 1], indices: [0, 1, 2],
    } satisfies Mechanism;
    const world = (position: Position) => floorMesh.projectLayerPoint(position, new Vector3());
    const layer = createMechanismLayer({
        mechanisms: [board, { ...board, id: 'second' }, fallback], rockModels: { board: boardModel },
    } as Region, world, new Map([[31, -1], [35, 1]]));
    t.after(() => layer.dispose());
    const frames = layer.group.children.filter((child) => child instanceof Group);
    const [mesh, secondMesh, surface] = frames.map((frame) => frame.children[0].children[0] as Mesh);
    const line = layer.group.children.find((child) => child instanceof LineSegments2)!;
    const deck = mesh.geometry.boundingBox!.max.y * board.body.scale[1];
    assert.equal(mesh.geometry, secondMesh.geometry);
    assert.equal(mesh.position.y, deck * (floorMesh.heightScale - 1));
    assert.equal(mesh.receiveShadow, true);
    assert.equal(mesh.material.side, FrontSide);
    assert.equal(surface.material.side, DoubleSide);

    layer.focus(-1);
    assert.deepEqual(frames.map(({ visible }) => visible), [true, true, false]);
    assert.equal(line.geometry.getAttribute('instanceStart').count, 2);
    layer.fade(1, 1, 0);
    assert.equal(line.visible, false);
    assert.equal(frames[0].visible, true);
    layer.fade(1);
    assert.equal(line.visible, true);

    layer.fade(.4);
    assert.equal(mesh.material.opacity, .4);
    assert.equal(mesh.material.depthWrite, false);
    layer.fade(1);
    assert.equal(mesh.material.depthWrite, true);
    assert.equal(layer.update(0, true), true);
    layer.update(100, true);
    assert(frames[0].position.equals(world([.5, 20, 0])));
    assert.equal(layer.update(200, false), false);
    assert(frames[0].position.equals(world([.5, 20, 0])));
    layer.restart();
    assert(frames[0].position.equals(world(board.path[0])));

    layer.focus(null, { elevation: 40, halfBand: 5, min: 35, max: 45, activeBatchIds: new Set(), sliceBase: true });
    assert.deepEqual(frames.map(({ visible }) => visible), [false, false, true]);
    assert.equal(line.geometry.getAttribute('instanceStart').count, 1);
});
