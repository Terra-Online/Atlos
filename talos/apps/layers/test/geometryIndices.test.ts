import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vector3 } from 'three';
import { regionCatalog, regionManifests } from '../scripts/release/asset-version.mjs';
import { createFloorGeometry } from '../src/scene/region/floorMesh.ts';
import { test, type TestContext } from 'node:test';
import { packGeometry } from '../scripts/region/generate-world.mjs';
import type { GeometrySize, Position } from '../src/model/region.ts';
import { importModule, setGlobal } from './importModule.ts';

const positions = new Float32Array([0, -0, 1.25, 2, 1, 1, 0, 1, 2]);
const odd = new Uint16Array([0, 2, 1]);
const even = new Uint16Array([0, 1, 2, 0, 2, 1]);
const wide = new Uint32Array([2, 1, 0]);
const bytesOf = (values: Float32Array | Uint16Array | Uint32Array) =>
    Buffer.from(values.buffer, values.byteOffset, values.byteLength);
const size = (indices: number, indexType?: GeometrySize['indexType']): GeometrySize =>
    ({ positions: positions.length, indices, ...(indexType && { indexType }) });
const oddSize = size(odd.length, 'u16');
const evenSize = size(even.length, 'u16');
const wideSize = size(wide.length, 'u32');
const legacySize = size(wide.length);
const oddBlock = Buffer.concat([bytesOf(positions), bytesOf(odd), Buffer.from([0, 0])]);
const evenBlock = Buffer.concat([bytesOf(positions), bytesOf(even)]);
const wideBlock = Buffer.concat([bytesOf(positions), bytesOf(wide)]);

async function setup(t: TestContext, respond: (file: string) => Response) {
    setGlobal(t, 'location', { origin: 'https://layers.example' });
    t.mock.method(globalThis, 'fetch', (url: URL) => respond(url.pathname.split('/').pop()!));
    const region: typeof import('../src/model/region.ts') = await importModule(t, new URL('../src/model/region.ts', import.meta.url));
    return region;
}

test('the generator writes Float32 positions and narrows only blocks within both Uint16 limits', () => {
    const buffers: Buffer[] = [];
    assert.deepEqual(packGeometry(buffers, { positions, indices: [...odd] }), oddSize);
    assert.deepEqual(packGeometry(buffers, { positions, indices: new Uint32Array(even) }), evenSize);
    assert.deepEqual(Buffer.concat(buffers), Buffer.concat([oddBlock, evenBlock]));

    const maxPositions = new Float32Array(0xffff * 3);
    assert.equal(packGeometry([], { positions: maxPositions, indices: [0, 0xfffe, 1] }).indexType, 'u16');
    assert.equal(packGeometry([], { positions: new Float32Array(0x10000 * 3), indices: [0, 2, 1] }).indexType, 'u32');
    const largeIndex: Buffer[] = [];
    assert.equal(packGeometry(largeIndex, { positions, indices: [0, 0x10000, 1] }).indexType, 'u32');
    assert.deepEqual(Buffer.concat(largeIndex), Buffer.concat([bytesOf(positions), bytesOf(new Uint32Array([0, 0x10000, 1]))]));
    assert.equal(packGeometry([], { positions, indices: [0, -1, 1] }).indexType, 'u32');
});

test('terrain reads odd and even Uint16 blocks, explicit Uint32, and legacy Uint32 in one binary', async (t) => {
    const bytes = Buffer.concat([oddBlock, evenBlock, wideBlock, wideBlock]);
    const { loadTerrain } = await setup(t, () => new Response(bytes));
    const source = {
        binary: 'map02_lv011-000000000000.bin',
        batches: [oddSize, evenSize, wideSize, legacySize].map((part, id) => ({ ...part, id })),
    };
    const terrain = await loadTerrain(source, new AbortController().signal);
    assert.deepEqual(terrain.batches, [odd, even, wide, wide].map((indices, id) => ({ id, positions, indices })));
});

test('terrain rejects missing or extra bytes, nonzero padding, and unknown index types', async (t) => {
    let bytes = oddBlock.subarray(0, -2);
    const { loadTerrain } = await setup(t, () => new Response(bytes));
    const binary = 'map02_lv011-000000000000.bin';
    const signal = new AbortController().signal;
    const load = (part: GeometrySize = oddSize) => loadTerrain({ binary, batches: [{ ...part, id: 0 }] }, signal);
    await assert.rejects(load(), /geometry size does not match/);
    bytes = Buffer.concat([oddBlock, Buffer.from([0])]);
    await assert.rejects(load(), /geometry size does not match/);
    bytes = Buffer.from(oddBlock);
    bytes[bytes.length - 2] = 1;
    await assert.rejects(load(), /geometry size does not match/);
    bytes = wideBlock;
    const invalid = JSON.parse(JSON.stringify({ ...wideSize, indexType: 'u8' }));
    await assert.rejects(load(invalid), /geometry size does not match/);
});

test('landmark rotors retain their motion and follow the padded base', async (t) => {
    const { loadLandmark } = await setup(t, () => new Response(Buffer.concat([oddBlock, wideBlock])));
    const level = 'map02_lv011';
    const rotor = {
        pivot: [2, 1, 0] as Position, axis: [0, 1, 0] as Position, speed: 2,
        motion: { frameRate: 24, angles: [0, Math.PI] },
    };
    const styles = [{ start: 0, count: 3, color: 0x123456 }];
    const landmark = await loadLandmark({ level, landmark: {
        ...oddSize, binary: level + '-landmarks-000000000000.bin', styles,
        rotors: [{ ...wideSize, ...rotor }],
    } }, new AbortController().signal);
    assert.deepEqual(landmark, {
        base: { positions, indices: odd }, styles,
        rotors: [{ ...rotor, positions, indices: wide }],
    });
});

test('world relief reads mixed widths after validating its manifest', async (t) => {
    const regions = [oddSize, legacySize].map((relief, i) => {
        const level = 'map02_lv01' + (i + 1);
        return {
            subregion: 'WL_' + (11 + i), level, bounds: { min: [0, 0, 0], max: [2, 2, 2] }, relief,
            terrain: { binary: level + '-000000000000.bin', batches: [{ ...evenSize, id: 0 }] },
        };
    });
    let manifest = { version: 2, binary: 'world-000000000000.bin', regions: regions.map((region, i) =>
        i === 0 ? { ...region, relief: { ...oddSize, indexType: 'u8' } } : region) };
    const index = { version: 2, regions: Object.fromEntries(regions.map(({ subregion, level }) => [subregion, level])) };
    const region = await setup(t, (file) => {
        if (file === 'index.json') return Response.json(index);
        if (file === 'world.json') return Response.json(manifest);
        assert.equal(file, manifest.binary);
        return new Response(Buffer.concat([oddBlock, wideBlock]));
    });
    const world: typeof import('../src/model/world.ts') = await importModule(t, new URL('../src/model/world.ts', import.meta.url), {
        './region': region,
    });
    const { signal } = new AbortController();
    await assert.rejects(world.loadWorld(signal), /Unsupported diorama overview data/);
    manifest = { ...manifest, regions };
    const relief = await world.loadWorldRelief(await world.loadWorld(signal), signal);
    assert.deepEqual(relief, new Map([
        ['WL_11', { positions, indices: odd }],
        ['WL_12', { positions, indices: wide }],
    ]));
});

test('catalog revision follows the publication graph including portal-only destinations', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'layers-catalog-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const write = (file: string, value: unknown) => writeFileSync(join(root, file), JSON.stringify(value));
    write('index.json', { version: 2, regions: { WL_11: 'map02_lv011' } });
    write('world.json', { version: 2, binary: 'world-000000000000.bin', regions: [{ subregion: 'WL_11', level: 'map02_lv011' }] });
    write('map02_lv011.json', { version: 2, subregion: 'WL_11', level: 'map02_lv011', binary: 'map02_lv011-000000000000.bin',
        portals: [{ subregion: 'WL_11', target: 'indie_dg001' }] });
    const portal = { version: 2, subregion: 'WL_11', level: 'indie_dg001', binary: 'indie_dg001-000000000000.bin',
        portals: [{ subregion: 'WL_11', target: 'map02_lv011' }] };
    write('indie_dg001.json', portal);
    assert.deepEqual(regionManifests(root).files, ['index.json', 'indie_dg001.json', 'map02_lv011.json', 'world.json']);
    const { version } = regionCatalog('', root);
    for (const local of [{ quests: [] }, { quests: ['new'] }]) {
        write('quest-tree.json', local);
        assert.equal(regionCatalog('', root).version, version);
    }
    write('indie_dg001.json', { ...portal, name: 'New portal label' });
    assert.notEqual(regionCatalog('', root).version, version);
});

test('floor index width accounts for the expanded rim vertices at the restart boundary', () => {
    for (const expanded of [65535, 65536]) {
        const positions = new Float32Array((expanded - 12) * 3);
        positions.set([0, 0, 0, 0, 0, 2, 2, 0, 0]);
        const geometry = createFloorGeometry({ id: 1, positions, indices: new Uint16Array([0, 1, 2]) }, new Vector3(), [0, 2]);
        assert.equal(geometry.getAttribute('position').count, expanded);
        assert.ok(geometry.index!.array instanceof (expanded === 65535 ? Uint16Array : Uint32Array));
        assert.deepEqual(Array.from(geometry.index!.array.slice(0, 3)), [0, 2, 1]);
        assert.equal(geometry.index!.getX(19), expanded - 1);
        geometry.dispose();
    }
});
