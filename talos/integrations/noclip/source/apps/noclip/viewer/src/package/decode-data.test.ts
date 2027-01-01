import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
	AvifChannelKind,
	AvifTextureFlags,
	AvifTextureMode,
	encodeAvifTexture,
	generateRgbaMipChain,
} from '@endfield/noclip-format/avif-texture';
import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import { encodeFoliageBlock, FOLIAGE_INSTANCE_BYTES } from '@endfield/noclip-format/foliage';
import { encodeInstanceBlock } from '@endfield/noclip-format/instances';

import { RowKind } from '../content/instance-rows.ts';

import { blockFormat, expandedBytes } from './block-texture.ts';
import { decodeData } from './decode-data.ts';
import { instanceJob, SharedBytes } from './decode-pool.ts';

it('uploads an R8 coverage mask as a single plane, including the original tail', async () => {
	const plane = (value: number) => ({ kind: AvifChannelKind.Constant, value } as const);
	const data = encodeAvifTexture({
		mode: AvifTextureMode.SplitChannels,
		flags: AvifTextureFlags.StackedMips | AvifTextureFlags.RedOnly,
		width: 4, height: 2, slices: 1, levelCount: 3,
		levels: [[plane(63), plane(0), plane(0), plane(255)]],
	});
	const job = {
		kind: 'texture', id: 0, buffer: 0, offset: 0, length: data.length,
		last: true, codec: BlobCodec.Avif, rawLength: 11,
	} as const;
	const { response } = await decodeData(job, data.slice().buffer);
	assert.equal(response.kind, 'texture');
	if (response.kind === 'texture') {
		assert.deepEqual(new Uint8Array(response.data), new Uint8Array(11).fill(63));
	}
	await assert.rejects(decodeData({ ...job, rawLength: 44 }, data.slice().buffer), /rawLength/);
	const rgba = data.slice();
	rgba[1] = AvifTextureFlags.StackedMips;
	const full = await decodeData({ ...job, rawLength: 44 }, rgba.buffer);
	assert.equal(full.response.kind, 'texture');
	if (full.response.kind === 'texture') {
		assert.deepEqual([...new Uint8Array(full.response.data)], Array(11).fill([63, 0, 0, 255]).flat());
	}
});

it('expands BC channels in worker order across array slices, including sub-block mip tails', async () => {
	const image = { format: 'bc5-rg-unorm', width: 4, height: 4, depthOrArrayLayers: 2, levels: 3 };
	const raw = new Uint8Array(16 * 6);
	const expected: number[] = [];
	for (let i = 0; i < 6; i++) {
		raw[i * 16] = 50 + i;
		raw[i * 16 + 8] = 180 - i;
		for (let p = 0; p < (16 >> (2 * (i >> 1))); p++) {
			expected.push(50 + i, 180 - i);
		}
	}
	const job = {
		id: 7, kind: 'texture', buffer: 0, offset: 0, length: raw.length,
		last: false, codec: BlobCodec.None, rawLength: raw.length,
	} as const;
	const { response, transfer } = await decodeData({ ...job, expand: image }, raw.buffer);
	assert.equal(response.kind, 'texture');
	if (response.kind === 'texture') {
		assert.deepEqual([...new Uint8Array(response.data)], expected);
		assert.equal(response.data.byteLength, expandedBytes(image));
		assert.equal(transfer[0], response.data);
	}
	const native = await decodeData(job, raw.buffer);
	assert.equal(native.response.kind, 'texture');
	if (native.response.kind === 'texture') {
		assert.deepEqual(new Uint8Array(native.response.data), raw);
	}
	await assert.rejects(decodeData({ ...job, expand: { ...image, levels: 2 } }, raw.buffer), /dimensions/);
	assert.equal(blockFormat('bc7-rgba-unorm-srgb')?.format, 'rgba8unorm-srgb');
	assert.equal(blockFormat('bc6h-rgb-ufloat'), undefined);
});

it('synthesizes skipped texture levels in the worker without reading neighbouring pieces', async () => {
	const top = Uint8Array.from({ length: 8 * 4 * 4 }, (_, i) => (i * 73) & 255);
	const data = new Uint8Array(top.length + 32).fill(255);
	data.set(top, 16);
	const { response, transfer } = await decodeData(
		{
			id: 4,
			kind: 'texture',
			buffer: 0,
			offset: 16,
			length: top.length,
			last: false,
			codec: BlobCodec.None,
			rawLength: top.length,
			jump: { width: 8, height: 4, slices: 1, levels: 4, preserveAlphaCoverage: true },
		},
		data.buffer,
	);
	assert.equal(response.kind, 'texture');
	if (response.kind === 'texture') {
		assert.equal(response.generatedLevels, 4);
		assert.deepEqual(new Uint8Array(response.data), generateRgbaMipChain(top, 8, 4, 1, 4, true));
		assert.deepEqual(transfer, [response.data]);
	}
});

it('frames detail foliage using the package chain palette', async () => {
	const encoded = encodeFoliageBlock({
		origin: [1, 2, 3],
		palette: BigUint64Array.of(0x1234n),
		clusters: [
			{ chain: 0, firstInstance: 0, instanceCount: 1, center: [0, 0, 0], halfExtents: [1, 1, 1], rendererHalfSize: 1 },
		],
		instances: new Uint8Array(FOLIAGE_INSTANCE_BYTES),
	});
	const job = instanceJob(BlobKind.Foliage, {
		bytes: new SharedBytes(encoded.slice().buffer, 1),
		offset: 0,
		length: encoded.length,
		codec: BlobCodec.None,
		rawLength: encoded.length,
	}, RowKind.Detail);
	const { response } = await decodeData(
		{ ...job, id: 1, buffer: 0, last: true }, job.bytes.data, new Map([[0x1234n, 42]]),
	);
	assert.equal(response.kind, 'instances');
	if (response.kind === 'instances') {
		assert.deepEqual([...response.runs], [42, 0, 1]);
		assert.equal(response.foliageClusters?.length, 3);
	}
});

it('CPU decoding respects the blob range inside a shared read', async () => {
	const bytes = Uint8Array.from([99, 1, 2, 3, 99]);
	const decoded = await decodeData(
		{
			id: 1,
			kind: 'layer',
			buffer: 0,
			offset: 1,
			length: 3,
			last: true,
			codec: BlobCodec.None,
			rawLength: 3,
		},
		bytes.buffer,
	);
	assert.equal(decoded.response.kind, 'layer');
	if (decoded.response.kind === 'layer') {
		assert.deepEqual([...new Uint8Array(decoded.response.data)], [1, 2, 3]);
	}
	assert.deepEqual([...bytes], [99, 1, 2, 3, 99]);
});

it('CPU instance decoding reads the current package layout for point framing', async () => {
	const encoded = encodeInstanceBlock({
		origin: [12, 3, 45],
		chains: new Uint32Array([0]),
		transforms: new Float32Array([1, 0, 0, 2, 0, 1, 0, 4, 0, 0, 1, 6]),
		bounds: new Float32Array([2, 4, 6, 1, 1, 1]),
		decals: { rows: new Uint32Array(), values: new Float32Array() },
		spins: { rows: new Uint32Array(), values: new Float32Array() },
		floaters: { rows: new Uint32Array(), values: new Uint32Array() },
		rides: { rows: new Uint32Array([0]), values: new Uint32Array([0]) },
		paths: [{ frameRate: 1, offsets: new Float32Array([0, 0, 0, 2, 0, 0]) }],
	});
	const decoded = await decodeData(
		{
			id: 2,
			kind: 'instances',
			buffer: 0,
			offset: 0,
			length: encoded.byteLength,
			last: true,
			codec: BlobCodec.None,
			rawLength: encoded.byteLength,
			rowKinds: RowKind.Detail,
		},
		encoded.slice().buffer,
	);
	assert.equal(decoded.response.kind, 'instances');
	if (decoded.response.kind === 'instances') {
		assert.deepEqual(decoded.response.origin, [12, 3, 45]);
		assert.deepEqual([...decoded.response.runs], [0, 0, 1]);
		assert.deepEqual([...decoded.response.rides!.pathOf], [0]);
		assert.ok(decoded.transfer.includes(decoded.response.rides!.paths[0].offsets.buffer));
	}
});
