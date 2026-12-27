import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vector3 } from 'three';
import { regionCatalog, regionManifests } from '../scripts/release/asset-version.mjs';
import { createFloorGeometry } from '../src/scene/region/floorMesh.ts';
import { test, type TestContext } from 'node:test';
import { packGeometry } from '../scripts/region/generate-world.mjs';
import { decodeTransport, encodeTransport } from '../src/model/geometryTransport.ts';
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

test('transport preserves raw position bits and wrapped index deltas across aligned blocks', () => {
    const original = Buffer.concat([oddBlock, evenBlock, wideBlock, wideBlock]);
    // An unencoded buffer with the same leading bytes as the signature stays unencoded.
    original.write('ALT1');
    original.writeUInt16LE(65535, positions.byteLength);
    original.writeUInt16LE(32768, positions.byteLength + 4);
    original.writeUInt32LE(0xffffffff, oddBlock.length + evenBlock.length + positions.byteLength);
    const parts = [oddSize, evenSize, wideSize, legacySize];
    const bytes = Uint8Array.from(original).buffer;
    assert.equal(decodeTransport(bytes, parts, 'invalid'), bytes);
    const packed = encodeTransport(original, parts, 'invalid');
    assert.deepEqual(Buffer.from(decodeTransport(packed.slice().buffer, parts, 'invalid')), original);
    for (const index of [3, 4, 8, 8 + oddBlock.length - 1, packed.length - 1]) {
        const damaged = packed.slice();
        damaged[index] ^= 1;
        assert.throws(() => decodeTransport(damaged.buffer, parts, 'invalid'), /invalid/);
    }
    for (const damaged of [new Uint8Array(3), packed.slice(0, -1), new Uint8Array(packed.length + 1)]) {
        assert.throws(() => decodeTransport(damaged.buffer, parts, 'invalid'), /invalid/);
    }
    original[oddBlock.length - 1] = 1;
    assert.throws(() => encodeTransport(original, parts, 'invalid'), /invalid/);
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
    const mesh = (prefix: string, data: Buffer) => {
        const file = prefix + '-' + createHash('sha256').update(data).digest('hex').slice(0, 12) + '.bin';
        writeFileSync(join(root, file), data);
        return file;
    };
    const level = 'map02_lv011', subregion = 'WL_11';
    const batches = [{ ...oddSize, id: 0 }];
    const terrain = { binary: mesh(level, oddBlock), batches };
    const landmark = { ...wideSize, binary: mesh(level + '-landmarks', wideBlock) };
    const world = { version: 2, binary: mesh('world', evenBlock), regions: [{ subregion, level, terrain, landmark, relief: evenSize }] };
    write('index.json', { version: 2, regions: { WL_11: level } });
    write('world.json', world);
    write('map02_lv011.json', { version: 2, subregion, level, ...terrain, landmark,
        portals: [{ subregion, target: 'indie_dg001' }] });
    const portal = { version: 2, subregion, level: 'indie_dg001', binary: mesh('indie_dg001', oddBlock), batches,
        portals: [{ subregion, target: level }] };
    write('indie_dg001.json', portal);
    assert.deepEqual(regionManifests(root).files, ['index.json', 'indie_dg001.json', 'map02_lv011.json', 'world.json']);
    const files = new Map<string, string | Uint8Array>();
    const { version, geometry } = regionCatalog('', root, undefined, files);
    const manifest = (file: string) => JSON.parse(String(files.get(version + '/' + file)));
    const overview = manifest('world.json');
    const region = manifest(level + '.json');
    assert.deepEqual(geometry[level], [region.binary, region.landmark.binary]);
    assert.deepEqual(geometry.indie_dg001, [manifest('indie_dg001.json').binary]);
    assert.equal(overview.regions[0].terrain.binary, region.binary);
    assert.deepEqual(overview.regions[0].landmark, region.landmark);
    assert.notEqual(overview.binary, world.binary);
    assert.notEqual(region.landmark.binary, landmark.binary);
    assert.notEqual(region.binary, terrain.binary);
    assert(!files.has(terrain.binary));
    const packed = files.get(geometry[level][0]);
    assert(packed instanceof Uint8Array);
    assert.deepEqual(Buffer.from(decodeTransport(packed.slice().buffer, batches, 'invalid')), oddBlock);
    for (const local of [{ quests: [] }, { quests: ['new'] }]) {
        write('quest-tree.json', local);
        assert.equal(regionCatalog('', root).version, version);
    }
    write('indie_dg001.json', { ...portal, name: 'New portal label' });
    assert.notEqual(regionCatalog('', root).version, version);
    write('world.json', { ...world, regions: [{ ...world.regions[0], terrain: { ...terrain, batches: [] } }] });
    assert.throws(() => regionCatalog('', root), /overview terrain/);
    write('world.json', world);
    writeFileSync(join(root, portal.binary), evenBlock);
    assert.throws(() => regionCatalog('', root), /geometry for indie_dg001/);
    rmSync(join(root, portal.binary));
    assert.throws(() => regionCatalog('', root), /ENOENT/);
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
