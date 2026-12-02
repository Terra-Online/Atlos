import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importModule } from './importModule.ts';

test('the office building projection emits one surface for its explicitly selected effect stack', async (t) => {
    const scene = 'indie_dg005';
    const generation = 'office-fixture';
    const instance = { id: 134217389, blob: 930, row: 188 };
    let blendedMaterials: number[] | undefined;
    const draws = [473, 475, 476].map((material) => ({
        material, role: 0, particles: null, geometry: 0, submesh: 0, lod: 2,
    }));
    // All three passes draw the same surface. Low queues alone must not admit effect stacks.
    const entries = Object.fromEntries(draws.map(({ material }) => [material, {
        status: 'ready', surface: { kind: 'effectStack' }, renderQueue: material === 475 ? 3100 : 2900,
    }]));
    const chains = new Uint32Array(instance.row + 1);
    const transforms = new Float32Array(chains.length * 12);
    transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], instance.row * 12);
    const vertices = new Float32Array([0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 1]);
    const indices = new Uint16Array([0, 1, 2]);
    const { loadLandmarks }: typeof import('../scripts/region/landmark-source.mjs') = await importModule(t,
        new URL('../scripts/region/landmark-source.mjs', import.meta.url), {
            'node:fs/promises': {
                readFile: async () => JSON.stringify({
                    [scene]: { generation, levels: { [scene]: [{ ...instance, blendedMaterials }] } },
                }),
            },
            '../../../../.cache/noclip/packages/extractor/src/pack/read-package.ts': {
                PackedPackage: {
                    open: async () => ({
                        manifest: { generation },
                        chains: () => [{ draws }],
                        materials: () => ({ entries }),
                        geometries: () => ({ entry: () => ({ status: 'ready' }), blob: () => 0 }),
                        readInstanceBlock: async (blob: number) => {
                            assert.equal(blob, instance.blob);
                            return { chains, transforms, origin: [0, 0, 0] };
                        },
                        readBlob: async () => new Uint8Array(),
                        [Symbol.asyncDispose]() {},
                    }),
                },
            },
            '../../../../.cache/noclip/packages/package-format/src/instances.ts': {
                DrawRole: { Lit: 0 }, SPIN_FLOATS: 7,
            },
            '../../../../.cache/noclip/packages/package-format/src/geometry.ts': {
                decodeGeometryBlob: () => ({
                    vertexCount: 3, indexCount: 3, flags: 0,
                    streams: [{ attribute: 0, format: 0, flags: 0, data: new Uint8Array(vertices.buffer) }],
                    indices: new Uint8Array(indices.buffer),
                    submeshes: [{ firstIndex: 0, indexCount: 3, baseVertex: 0, vertexCount: 3 }],
                }),
                GEOMETRY_VERTEX_FORMATS: [{ size: 16 }],
                GeometryFlags: { IndexU32: 1 },
                GeometryStreamFlags: { Dequantize: 1 },
                GeometryVertexFormat: { Float32x4: 0, Unorm16x4: 1 },
                VertexAttribute: { Position: 0 },
            },
            '../../../../.cache/noclip/packages/extractor/node_modules/meshoptimizer/meshopt_decoder.mjs': {
                MeshoptDecoder: {
                    ready: Promise.resolve(),
                    decodeVertexBuffer: (target: Uint8Array, _count: number, _size: number, data: Uint8Array) =>
                        target.set(data),
                    decodeIndexBuffer: (target: Uint8Array, _count: number, _size: number, data: Uint8Array) =>
                        target.set(data),
                },
            },
        });

    for (blendedMaterials of [undefined, [], [474]]) {
        await assert.rejects(loadLandmarks(''), /No visible landmark mesh for indie_dg005\/134217389/);
    }
    blendedMaterials = [475];
    const building = (await loadLandmarks('')).get(scene);
    assert.deepEqual(building?.positions, [0, 0, 0, 1, 0, 0, 0, 0, 1]);
    assert.deepEqual(building?.indices, [0, 1, 2]);
});
