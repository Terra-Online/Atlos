import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { Color, DoubleSide, FrontSide, Vector3, type BufferGeometry, type Mesh, type ShaderMaterial } from 'three';
import * as region from '../src/model/region.ts';
import type { Connection, Position } from '../src/model/region.ts';
import type { ElevationSlice } from '../src/model/elevationCursor.ts';
import * as bridgeScene from '../src/scene/elements/bridgeScene.ts';
import * as jumpArc from '../src/scene/elements/jumpArc.ts';
import * as motion from '../../../src/services/map/core/canvas/canvasMarkerMotion.ts';
import { layersDataFile } from '../scripts/config/local-sources.mjs';
import { importModule, setGlobal } from './importModule.ts';

const { createBridgeLayer } = bridgeScene;

type Record = Pick<Connection, 'id' | 'positions'> & {
    prefab?: string;
    state: string;
    indexCountBySubmesh: number[];
    surface: NonNullable<Connection['surface']>;
};
type Sidecar = {
    scene: string;
    level: string;
    generation: string;
    source: { buildGuid: string; contentHash: string };
    records: Record[];
};
const inkSidecarPath = layersDataFile('yinglung-ink-surfaces.json');
const paintingSidecarPath = layersDataFile('painting-bridge-surfaces.json');
const hasInkSidecar = existsSync(inkSidecarPath);
const hasPaintingSidecar = existsSync(paintingSidecarPath);
const sampleSidecar: Sidecar = {
    scene: 'map02',
    level: 'map02_lv007',
    generation: 'sample-generation',
    source: { buildGuid: 'sample-build', contentHash: 'sample-hash' },
    records: [
        {
            id: 'sample-ink-bridge',
            prefab: 'sample_bridge.prefab',
            state: 'script:1=1',
            indexCountBySubmesh: [3],
            positions: [[0, 241.6, 0], [1, 241.6, 0], [0, 241.6, 1]],
            surface: { indices: [0, 1, 2] },
        },
    ],
};
const world = (point: Position) => new Vector3(...point);
const asBridge = ({ id, positions, surface, prefab }: Record, floor = 0): Connection =>
    ({ id, positions, surface: prefab ? { ...surface, deck: true } : surface, kind: 'bridge', floors: [floor] });
const band = (elevation: number, halfBand = 8): ElevationSlice => ({
    elevation, halfBand, min: elevation - halfBand, max: elevation + halfBand,
    activeBatchIds: new Set([101, 102]), sliceBase: true,
});

async function loadElevation(t: TestContext) {
    return await importModule(t, new URL('../src/model/elevationCursor.ts', import.meta.url), {
        '@/store/layer': { getLayerByTier: () => undefined },
        '@/services/map/core/canvas/canvasMarkerMotion': motion,
    }) as typeof import('../src/model/elevationCursor.ts');
}

async function loadInkModule(t: TestContext, open: () => unknown) {
    return await importModule(t, new URL('../scripts/region/ink-surfaces.mjs', import.meta.url), {
        '../../../../.cache/noclip/packages/extractor/src/pack/read-package.ts': { PackedPackage: { open } },
    }) as typeof import('../scripts/region/ink-surfaces.mjs');
}

test('validates Yinglung ink records before opening the packed placements', async (t) => {
    const open = t.mock.fn();
    const { loadYinglungInkSurfaces } = await loadInkModule(t, open);
    const entity = { id: 'ink-bridge', positions: [[0, 0, 0], [1, 0, 0], [0, 0, 1]], surface: { indices: [0, 1, 2] } };
    const { surface: _, ...withoutSurface } = entity;
    for (const [name, record, reason] of [
        ['missing surface', withoutSurface, 'surface object'],
        ['empty indices', { ...entity, surface: { indices: [] } }, 'surface indices in triples'],
        ['incomplete triangle', { ...entity, surface: { indices: [0, 1] } }, 'surface indices in triples'],
        ['out-of-range index', { ...entity, surface: { indices: [0, 1, 3] } }, 'surface index within positions'],
        ['fractional index', { ...entity, surface: { indices: [0, 1, 1.5] } }, 'surface index within positions'],
        ['non-finite position', { ...entity, positions: [[0, 0, 0], [1, Infinity, 0], [0, 0, 1]] }, 'finite'],
        ['empty positions', { ...entity, positions: [] }, 'non-empty positions'],
        ['wrong kind', { ...entity, kind: 'zipline' }, 'bridge kind'],
    ] as const) {
        await t.test(name, () => assert.rejects(
            loadYinglungInkSurfaces('release', sampleSidecar.source, { ...sampleSidecar, records: [record] }),
            new RegExp('Invalid Yinglung ink entity ink-bridge: expected .*' + reason),
        ));
    }
    for (const [name, overrides, error] of [
        ['empty records', { records: [] }, /non-empty Yinglung ink records/],
        ['invalid id', { records: [{ ...entity, id: '' }] }, /Yinglung ink entity at index 0: expected a non-empty id/],
        ['wrong scene', { scene: 'map01' }, /Yinglung ink scene map02/],
        ['wrong level', { level: 'map02_lv008' }, /Yinglung ink level map02_lv007/],
    ] as const) {
        await t.test(name, () => assert.rejects(
            loadYinglungInkSurfaces('release', sampleSidecar.source, { ...sampleSidecar, records: [entity], ...overrides }), error,
        ));
    }
    assert.equal(open.mock.callCount(), 0);
});

test('requires matching packed generation and disposes the open package on rejection', async (t) => {
    const dispose = t.mock.fn();
    const open = t.mock.fn(async () => ({
        manifest: { generation: sampleSidecar.generation, source: sampleSidecar.source },
        [Symbol.asyncDispose]: dispose,
    }));
    const { loadYinglungInkSurfaces } = await loadInkModule(t, open);
    await assert.rejects(
        loadYinglungInkSurfaces('release', sampleSidecar.source, { ...sampleSidecar, generation: 'different-generation' }),
        /Unverified Yinglung ink placements for map02/,
    );
    assert.equal(open.mock.callCount(), 1);
    assert.equal(dispose.mock.callCount(), 1);
    const ink = await loadYinglungInkSurfaces('release', sampleSidecar.source, sampleSidecar);
    assert.equal(ink.level, sampleSidecar.level);
    assert.deepEqual(ink.links, sampleSidecar.records.map((record) => {
        const { floors: _, ...link } = asBridge(record);
        return link;
    }));
    assert.equal(dispose.mock.callCount(), 2);
});

test('retains every authored bridge and room, including the seven Yinglung Pass witnesses', { skip: !hasInkSidecar }, async (t) => {
    const sidecar = JSON.parse(readFileSync(inkSidecarPath, 'utf8')) as Sidecar;
    const { records } = sidecar;
    const byId = new Map(records.map((record) => [record.id, record]));
    const { loadYinglungInkSurfaces } = await loadInkModule(t, () => ({
        manifest: { generation: sidecar.generation, source: sidecar.source },
        [Symbol.asyncDispose]() {},
    }));
    const ink = await loadYinglungInkSurfaces('release', sidecar.source);
    assert.equal(ink.level, sidecar.level);
    const bridges = records.filter(({ prefab }) => prefab);
    const rooms = records.filter(({ prefab }) => !prefab);
    const countTriangles = (items: Record[]) => items.reduce((sum, { surface }) => sum + surface.indices.length / 3, 0);
    assert.equal(byId.size, 122);
    assert.equal(bridges.length, 118);
    assert.equal(bridges.filter(({ state }) => state === 'script:10200150050=1').length, 114);
    assert.equal(bridges.filter(({ state }) => state === 'script:10200150054=1').length, 4);
    assert.equal(bridges.reduce((sum, { positions }) => sum + positions.length, 0), 1939);
    assert.equal(rooms.length, 4);
    assert.equal(rooms.reduce((sum, { indexCountBySubmesh }) => sum + indexCountBySubmesh.length, 0), 10);
    assert.equal(countTriangles(bridges), 1820);
    assert.equal(countTriangles(rooms), 4692);
    for (const id of ['1029177393', '1024720948', '1024852010', '1024851983', '1024983108', '1029177439', '1024983052']) {
        assert.ok(byId.get(id)?.prefab, 'Missing ink bridge ' + id);
    }
    assert(region.validConnectionSurfaces(records.map((record) => asBridge(record))));
    for (const { positions, surface, indexCountBySubmesh } of records) {
        assert.equal(new Set(positions.map((position) => position.join(','))).size, positions.length);
        assert.equal(surface.indices.length, indexCountBySubmesh.reduce((sum, count) => sum + count, 0));
    }
    for (const [id, elevation] of [['1029177791', 241.6], ['1029177781', 252.2]] as const) {
        const heights = byId.get(id)!.positions.map((position) => position[1]);
        assert(Math.abs((Math.min(...heights) + Math.max(...heights)) / 2 - elevation) < 0.1);
    }
});

test('renders all restored painting bridges and ink roads as LV010 decks', { skip: !hasPaintingSidecar }, async (t) => {
    const painting = JSON.parse(readFileSync(paintingSidecarPath, 'utf8')) as Pick<Sidecar, 'generation' | 'source'> & {
        records: { id: string; deckType: string }[];
    };
    const { loadPaintingBridgeSurfaces } = await loadInkModule(t, () => ({
        manifest: { generation: painting.generation, source: painting.source },
        [Symbol.asyncDispose]() {},
    }));
    const { level, links } = await loadPaintingBridgeSurfaces('release', painting.source);
    assert.equal(level, 'map02_lv010');
    assert.equal(painting.records.filter(({ deckType }) => deckType === 'bridge').length, 8);
    assert.equal(painting.records.filter(({ deckType }) => deckType === 'ink-road').length, 22);
    assert.equal(new Set(links.map(({ id }: Connection) => id)).size, 30);
    const decks = links.map((link: Omit<Connection, 'floors'>): Connection => ({ ...link, floors: [0] }));
    assert(region.validConnectionSurfaces(decks));
    assert(decks.every(({ surface }: Connection) => surface?.deck));

    const crossing = decks.find(({ id }: Connection) => id === '37900070021');
    assert(crossing?.surface);
    const zs = crossing.positions.map(([, , z]: Position) => z);
    assert(Math.min(...zs) < 1118 && Math.max(...zs) > 1145);
    const layer = createBridgeLayer(decks, world, new Map(), '#333');
    assert(layer?.surfaceMesh);
    t.after(() => layer.dispose());
    const sides = layer.surfaceMesh.geometry.getAttribute('deckSide');
    const tops = Array.from({ length: sides.count }, (_, i) => sides.getX(i)).filter((face) => face === 3);
    assert.equal(tops.length, 4678 * 3);
});

const room: Connection = {
    id: 'room', kind: 'bridge', floors: [101],
    positions: [[-8, 0, -2], [-6, 0, -2], [-8, 0, 3], [-8, 6, -2], [-8, 6, 3], [-6, 6, -2]],
    // Downward floor, X-facing wall and Z-facing wall, with shared source vertices.
    surface: { indices: [0, 1, 2, 0, 3, 4, 0, 5, 3] },
};
const ordinary: Connection = { id: 'ordinary', kind: 'bridge', positions: [[0, 1, 0], [4, 1, 0]], floors: [102] };
const rainbow: Connection = { ...ordinary, id: 'rainbow', kind: 'rainbowBridge' };

test('closes only the exposed ink deck edges at the ordinary bridge thickness', async (t) => {
    const { elevationMatchesConnection } = await loadElevation(t);
    const deck: Connection = {
        ...room, id: 'deck', positions: [[0, 3, 0], [0, 3, 2], [3, 3, 0], [3, 3, 2]],
        surface: { deck: true, indices: [0, 1, 2, 1, 2, 3] },
    };
    const heightScale = 1.6;
    const transform = ([x, y, z]: Position) => new Vector3(x, y * heightScale, -z);
    const layer = createBridgeLayer([deck, ordinary], transform, new Map(), '#333', 'bridge', heightScale)!;
    t.after(() => layer.dispose());
    const mesh = layer.surfaceMesh!;
    const { geometry } = mesh;
    const positions = geometry.getAttribute('position'), sides = geometry.getAttribute('deckSide');
    const top = [], bottom = [], edges = new Set<string>();
    for (let i = 0; i < positions.count; i += 3) {
        const a = new Vector3().fromBufferAttribute(positions, i);
        const b = new Vector3().fromBufferAttribute(positions, i + 1);
        const c = new Vector3().fromBufferAttribute(positions, i + 2);
        const normal = b.clone().sub(a).cross(c.clone().sub(a));
        if (sides.getX(i) === 3) {
            assert(normal.y > 0);
            top.push(a.y);
        } else if (normal.y < 0) {
            bottom.push(a.y);
        } else {
            assert(normal.y === 0);
            const axis = normal.x ? 'x' : 'z';
            const low = axis === 'x' ? 0 : -2;
            assert.equal(Math.sign(normal[axis]), a[axis] === low ? -1 : 1);
            edges.add(`${axis}:${a[axis]}`);
        }
    }
    assert.equal(positions.count / 3, 12);
    assert.equal(top.length, 2);
    assert.equal(bottom.length, 2);
    assert.deepEqual(edges, new Set(['x:0', 'x:3', 'z:0', 'z:-2']));
    layer.mesh.geometry.computeBoundingBox();
    const box = layer.mesh.geometry.boundingBox!;
    const thickness = box.max.y - box.min.y;
    assert(top.every((y) => Math.abs(y - 3 * heightScale) < 1e-6));
    assert(bottom.every((y) => Math.abs(y - (3 * heightScale - thickness)) < 1e-6));

    const slice = band(2.7, 0.1);
    layer.focus(null, slice);
    const clipped = mesh.geometry.getAttribute('position');
    assert(clipped.count > 0);
    assert(Array.from({ length: clipped.count }, (_, i) => clipped.getY(i)).every(
        (y) => y >= slice.min * heightScale - 1e-6 && y <= slice.max * heightScale + 1e-6));
    assert(elevationMatchesConnection(deck, slice));
    layer.focus(null, band(2, 0.1));
    assert.equal(mesh.visible, false);
    assert.equal(elevationMatchesConnection(deck, band(2, 0.1)), false);
});

test('projects room faces in rendered metres and uses two-sided stripes without ribbon borders', () => {
    const transform = ([x, y, z]: Position) => new Vector3(x + 2, 2 * (y - 1), -z);
    const layer = createBridgeLayer([room, ordinary, rainbow], transform, new Map(), '#333')!;
    const { geometry, material } = layer.surfaceMesh!;
    assert.equal(layer.mesh.material.side, FrontSide);
    assert.equal(layer.mesh.geometry.index?.count, 36);
    assert.equal(material.side, DoubleSide);
    assert.equal(material.polygonOffset, true);
    assert.equal(material.polygonOffsetFactor, -1);
    assert.equal(material.polygonOffsetUnits, -1);
    assert.match(material.fragmentShader, /float phase = \(deck\.x - deck\.y\) \/ 1\.45;/);
    assert.match(material.fragmentShader, /if \(sideFace > 1\.5\)\s*\{\s*gl_FragColor = vec4\(ink, opacity \* stripeOpacity\);\s*\} else \{\s*float edge/);
    assert.deepEqual([...geometry.getAttribute('deckSide').array], Array(9).fill(2));
    assert.deepEqual([...geometry.getAttribute('uv').array],
        [-6, 2, -4, 2, -6, -3, 2, -2, 2, 10, -3, 10, -6, -2, -4, 10, -6, 10]);
    assert.deepEqual([...geometry.getAttribute('position').array],
        room.surface!.indices.flatMap((index) => transform(room.positions[index]).toArray()));
    layer.dispose();
});

test('clips both sides of a height band in Unity coordinates and retains stripe projection', async (t) => {
    const { elevationMatchesConnection } = await loadElevation(t);
    const slice = band(3, 1);
    const transform = ([x, y, z]: Position) => new Vector3(x, y * 2, z);
    const layer = createBridgeLayer([room], transform, new Map(), '#333')!;
    const mesh = layer.surfaceMesh!;
    layer.focus(null, slice);
    const clipped = mesh.geometry;
    const points = clipped.getAttribute('position');
    const uv = clipped.getAttribute('uv');
    assert.equal(points.count, 12);
    assert.deepEqual(new Set(Array.from({ length: points.count }, (_, i) => points.getY(i))), new Set([4, 8]));
    for (let i = 0; i < points.count; i++) {
        assert.equal(uv.getX(i), i < 6 ? points.getZ(i) : points.getX(i));
        assert.equal(uv.getY(i), points.getY(i));
    }
    const disposed = t.mock.fn();
    clipped.addEventListener('dispose', disposed);
    layer.focus(null, slice);
    assert.strictEqual(mesh.geometry, clipped);
    layer.focus(null, band(4, 1));
    assert.notStrictEqual(mesh.geometry, clipped);
    assert.equal(disposed.mock.callCount(), 1);

    const disconnected: Connection = {
        ...room, positions: [[0, 0, 0], [1, 0, 0], [0, 0, 1], [0, 6, 0], [1, 6, 0], [0, 6, 1]],
        surface: { indices: [0, 1, 2, 3, 4, 5] },
    };
    assert.equal(elevationMatchesConnection(disconnected, slice), false);
    assert.equal(elevationMatchesConnection(room, slice), true);
    layer.dispose();
});

test('bridge geometry and legend agree on slice boundary contact and zero-area faces', async (t) => {
    const { elevationMatchesConnection } = await loadElevation(t);
    const slice = band(3, 1);
    const cases: [string, Position[], number][] = [
        ['vertex contact at the lower boundary', [[0, 2, 0], [1, 0, 0], [0, 1, 1]], 0],
        ['edge contact at the upper boundary', [[0, 4, 0], [1, 4, 0], [0, 5, 1]], 0],
        ['collinear vertices crossing the slice', [[0, 1, 0], [1, 3, 1], [2, 5, 2]], 0],
        ['flat face on the lower boundary', [[0, 2, 0], [1, 2, 0], [0, 2, 1]], 1],
    ];
    for (const [name, positions, triangles] of cases) {
        const connection = { ...room, positions, surface: { indices: [0, 1, 2] } };
        const layer = createBridgeLayer([connection], world, new Map(), '#333')!;
        t.after(() => layer.dispose());
        layer.focus(null, slice);
        assert.equal(layer.surfaceMesh!.geometry.getAttribute('position').count / 3, triangles, name);
        assert.equal(elevationMatchesConnection(connection, slice), triangles > 0, name);
    }
});

test('the facility layer themes, hides, focuses and disposes ribbons and stacked ink rooms together', async (t) => {
    const elevationCursor = await loadElevation(t);
    const { createFacilityLayer } = await importModule(t, new URL('../src/scene/elements/facilityScene.ts', import.meta.url), {
        './bridgeScene': bridgeScene, '../../model/region': region, '../../model/elevationCursor': elevationCursor,
        '../../model/facilityStyle': { facilityStyle: {} }, './jumpArc': jumpArc,
    }) as typeof import('../src/scene/elements/facilityScene.ts');
    const noop = () => {};
    setGlobal(t, 'document', {
        createElement: () => ({ getContext: () => ({ beginPath: noop, moveTo: noop, lineTo: noop,
            closePath: noop, arc: noop, fill: noop }) }),
    });
    const lower: Connection = {
        ...room, id: '1029177791', floors: [101],
        positions: [[0, 241.6, 0], [1, 241.6, 0], [0, 241.6, 1]],
        surface: { indices: [0, 1, 2] },
    };
    const upper: Connection = {
        ...room, id: '1029177781', floors: [102],
        positions: [[0, 252.2, 0], [1, 252.2, 0], [0, 252.2, 1]],
        surface: { indices: [0, 1, 2] },
    };
    const layer = createFacilityLayer([ordinary, rainbow, lower, upper], world, new Map([[101, 1], [102, 2]]), 1, '#222');
    const byMaterial = layer.group.children as Mesh<BufferGeometry, ShaderMaterial>[];
    const surface = byMaterial.find(({ material }) => material.side === DoubleSide)!;
    const conventional = byMaterial.find(({ material }) => material.side === FrontSide && material.uniforms.rainbow.value === 0)!;
    const rainbowMesh = byMaterial.find(({ material }) => material.uniforms.rainbow.value === 1)!;
    const observe = (resource: typeof surface.geometry | typeof surface.material) => {
        const disposed = t.mock.fn();
        resource.addEventListener('dispose', disposed);
        return disposed;
    };
    const disposed = byMaterial.flatMap(({ material, geometry }) => [observe(material), observe(geometry)]);
    layer.fade(1, new Map([['bridge', 0]]));
    assert.equal(surface.visible, false);
    assert.equal(conventional.visible, false);
    assert.equal(rainbowMesh.visible, true);
    layer.fade(0.8, new Map([['bridge', 0.5]]));
    assert.equal(rainbowMesh.material.uniforms.opacity.value, 0.8);
    assert.equal(surface.material.uniforms.opacity.value, 0.4);
    assert.equal(surface.visible, true);
    for (const color of ['#eee', new Color('#222').lerp(new Color('#eee'), .5), '#222']) {
        layer.setBridgeColor(color);
        for (const { material } of byMaterial) assert(material.uniforms.ink.value.equals(new Color(color)));
    }
    for (const [tier, connection, other, elevation] of [[1, lower, upper, 241.6], [2, upper, lower, 252.2]] as const) {
        layer.focus(tier);
        assert.equal(surface.geometry.getAttribute('position').count, connection.surface!.indices.length);
        disposed.push(observe(surface.geometry));
        const slice = band(elevation);
        assert(elevationCursor.elevationMatchesConnection(connection, slice));
        assert.equal(elevationCursor.elevationMatchesConnection(other, slice), false);
        layer.focus(null, slice);
        assert.equal(surface.geometry.getAttribute('position').count, connection.surface!.indices.length);
        assert([...surface.geometry.getAttribute('position').array].every((value, i) =>
            i % 3 !== 1 || (value >= slice.min && value <= slice.max)));
        disposed.push(observe(surface.geometry));
    }
    layer.dispose();
    for (const dispose of disposed) assert.equal(dispose.mock.callCount(), 1);
});
