import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';

import type { DecodedGeometry } from '../../package/decode-protocol.ts';

import { GeometryPools } from './geometry-pools.ts';
import { uploadGeometry } from './geometry-residency.ts';
import type { SkinAnimator } from './skin-animation.ts';
import { VertexBindings } from './vertex-bindings.ts';

const createDevice = (t: TestContext, maxBufferSize = 1 << 24) => {
	if (!('GPUBufferUsage' in globalThis)) {
		Object.defineProperty(globalThis, 'GPUBufferUsage', {
			configurable: true, value: { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32 },
		});
		t.after(() => { Reflect.deleteProperty(globalThis, 'GPUBufferUsage'); });
	}
	const storage = new WeakMap<GPUBuffer, ArrayBuffer>();
	const write = (dst: GPUBuffer, offset: number, source: ArrayBuffer | ArrayBufferView) => {
		const bytes = ArrayBuffer.isView(source)
			? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
		new Uint8Array(storage.get(dst)!).set(bytes, offset);
	};
	const device = {
		limits: { maxBufferSize },
		createBuffer({ size }: GPUBufferDescriptor) {
			const data = new ArrayBuffer(size);
			const buffer = { size, getMappedRange: () => data, unmap() {}, destroy() { storage.delete(buffer); } } as GPUBuffer;
			storage.set(buffer, data);
			return buffer;
		},
		createCommandEncoder: () => ({
			copyBufferToBuffer(src: GPUBuffer, from: number, dst: GPUBuffer, to: number, size: number) {
				write(dst, to, new Uint8Array(storage.get(src)!, from, size));
			},
			finish() {},
		}),
		queue: { writeBuffer: write, submit() {} },
	} as unknown as GPUDevice;
	return { device, storage };
};

it('rebases each submesh once and charges the uploaded index width, including vertex 0xffff', (t) => {
	const { device, storage } = createDevice(t);
	const geometry: DecodedGeometry = {
		id: 0, kind: 'geometry', vertexCount: 65539, indexSize: 2,
		indices: new Uint16Array([0, 1, 2, 0, 1, 0xffff]).buffer,
		positionFormat: 'unorm16x4', positions: new ArrayBuffer(65539 * 8),
		positionOffset: [0, 0, 0], positionScale: [1, 1, 1], normals: null,
		uvs: [null, null], uvFormat: 'unorm16x2', uvTransforms: [[1, 1, 0, 0], [1, 1, 0, 0]],
		tangents: null, colors: null, skin: null,
		submeshes: [
			{ firstIndex: 0, indexCount: 3, baseVertex: 0 },
			{ firstIndex: 3, indexCount: 3, baseVertex: 3 },
		],
	};
	const upload = (absoluteIndices: boolean) => {
		const pools = new GeometryPools(device, { absoluteIndices });
		const owners = { pools, bindings: new VertexBindings(device), skins: {} as SkinAnimator };
		// The first allocation forces a nonzero vertex and index offset.
		uploadGeometry(device, owners, 0, {
			...geometry, vertexCount: 3, positions: new ArrayBuffer(24),
			indices: geometry.indices.slice(0, 8), submeshes: [geometry.submeshes[0]],
		});
		return uploadGeometry(device, owners, 1, geometry);
	};
	const gl = upload(true);
	const native = upload(false);
	assert.equal(gl.indices.format, 'uint32');
	assert.equal(native.indices.format, 'uint16');
	assert.equal(gl.bytes - native.bytes, 6 * (4 - 2));
	assert.deepEqual(gl.submeshes.map(s => [s.firstIndex, s.baseVertex]), [[4, 0], [7, 0]]);
	assert.deepEqual(native.submeshes.map(s => [s.firstIndex, s.baseVertex]), [[4, 3], [7, 6]]);
	assert.deepEqual([...new Uint32Array(storage.get(gl.indices.buffer)!, 16, 6)], [3, 4, 5, 6, 7, 65541]);
	assert.deepEqual([...new Uint16Array(storage.get(native.indices.buffer)!, 8, 6)], [0, 1, 2, 0, 1, 0xffff]);
});

it('rebases across independent vertex and index pages and releases only empty pages', (t) => {
	// Each vertex page fits two triangles, each index page fits three.
	const { device, storage } = createDevice(t, 48);
	const pools = new GeometryPools(device, { absoluteIndices: true });
	const place = () => pools.place({
		vertexCount: 3, positionFormat: 'unorm16x4', uvFormat: 'unorm16x2',
		streams: { position: new ArrayBuffer(24), normal: null, uv0: null, uv1: null, tangent: null, color: null },
		indices: new Uint16Array([0, 1, 2, 0]).buffer, indexFormat: 'uint16',
		submeshes: [{ firstIndex: 0, indexCount: 3, baseVertex: 0 }],
	})!;
	const a = place(), b = place(), c = place(), d = place();
	assert.equal(a.vertices, b.vertices);
	assert.notEqual(b.vertices, c.vertices);
	assert.equal(b.indices, c.indices);
	assert.notEqual(c.indices, d.indices);
	const read = (g: typeof a) => [...new Uint32Array(storage.get(g.indices.buffer)!, g.firstIndex * 4, 3)];
	assert.deepEqual(read(c), [0, 1, 2]);
	assert.deepEqual(read(d), [3, 4, 5]);
	const bytes = pools.bytes;
	pools.free(a.placement);
	const e = place();
	assert.equal(e.vertices, a.vertices);
	assert.equal(e.firstIndex, a.firstIndex);
	assert.equal(pools.bytes, bytes);
	pools.free(e.placement);
	pools.free(b.placement);
	assert.equal(storage.has(a.vertices.streams[0].buffer!), false);
	assert.deepEqual(read(c), [0, 1, 2]);
	pools.free(c.placement);
	assert.equal(storage.has(a.indices.buffer), false);
	assert.deepEqual(read(d), [3, 4, 5]);
	pools.free(d.placement);
	assert.equal(pools.bytes, 0);
});
