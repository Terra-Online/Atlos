import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import type { BlobRecord } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import { restoreBootOffsets } from '@endfield/noclip-format/boot';
import { type ArchiveInfo, CORE_ARCHIVE, CORE_PATHS } from '@endfield/noclip-format/manifest';
import { decodeTextureTable, encodeTextureTable } from '@endfield/noclip-format/texture-table';
import type { ReadyTexture } from '@endfield/noclip-format/textures';

import { encodeArchive, fromUint8Array, openArchive } from '@mary-ext/czar';

import { writeSharedAssets } from './shared-assets.ts';

const temporary = async (t: TestContext) => {
	const root = await mkdtemp(join(tmpdir(), 'shared-assets-'));
	t.after(async () => rm(root, { recursive: true, force: true }));
	return root;
};

const scene = async (root: string, id: string, inputs: Buffer[], order: number[]) => {
	const directory = join(root, id);
	const name = 'assets/source.czar';
	const bytes = encodeArchive(inputs.map((data, i) => ({ path: String(i), data })));
	await mkdir(join(directory, 'assets'), { recursive: true });
	await writeFile(join(directory, name), bytes);
	const { files } = await openArchive(fromUint8Array(bytes));
	const dataOffset = files[0].position;
	const archives: ArchiveInfo[] = [
		{ role: 'core', name: CORE_ARCHIVE },
		{ role: 'assets', name, size: bytes.length, dataOffset, tile: null },
		{ role: 'irradiance', name: 'irradiance/0_0.czar', size: 200, dataOffset: 64 },
	];
	const manifest = { scene: { id, name: null }, archives };
	const blobs: BlobRecord[] = order.map((id) => ({
		kind: BlobKind.Texture,
		codec: BlobCodec.None,
		archive: 1,
		offset: files[id].position - dataOffset,
		length: files[id].size,
		rawLength: files[id].size,
	}));
	blobs.push(
		{ ...blobs[0], kind: BlobKind.Instances, archive: 0, offset: 48 },
		{ ...blobs[0], kind: BlobKind.Irradiance, archive: 2, offset: 64 },
	);
	return { directory, manifest, blobs };
};

it('shares exact stored bytes by scene membership and preserves dense boot ranks and non-asset ids', async (t) => {
	const root = await temporary(t);
	const first = Buffer.alloc(17, 3);
	const second = Buffer.from('mask');
	const a = await scene(
		root,
		'a',
		[first, Buffer.from('tile'), second, first, Buffer.from('unused')],
		[2, 0, 1, 2, 3],
	);
	const b = await scene(root, 'b', [second, Buffer.from('rock'), first], [2, 0, 1]);
	const original = structuredClone([a, b]);
	const before = await readFile(join(a.directory, 'assets/source.czar'));
	const out = join(root, 'out');
	await writeSharedAssets(out, [b, a]);
	assert.equal((await readdir(join(out, 'shared'))).length, 3);
	const ref = (input: typeof a, id: number) => input.manifest.archives[input.blobs[id].archive];
	const shared = ref(a, 0);
	assert.equal(shared.role, 'assets');
	assert.deepEqual(shared, ref(b, 0));
	assert.notEqual(ref(a, 2).name, ref(b, 2).name);
	assert.deepEqual(a.blobs.map((r) => r.offset), [32, 0, 0, 32, 0, 48, 64]);
	assert.deepEqual(b.blobs.map((r) => r.offset), [0, 32, 0, 48, 64]);
	assert.deepEqual(a.blobs.slice(-2).map((r) => r.archive), [0, 1]);
	assert.deepEqual(ref(a, 6), original[0].manifest.archives[2]);
	const compressed = [2, 3, 0, 3].map((offset) => ({ ...a.blobs[0], offset }));
	for (const i of [1, 3]) {
		compressed[i].length = first.length;
	}
	restoreBootOffsets(compressed);
	assert.deepEqual(compressed.map((r) => r.offset), [0, 1, 3, 4].map((id) => a.blobs[id].offset));

	const pack = await openArchive(fromUint8Array(await readFile(join(out, shared.name))));
	assert.equal(pack.files.length, 2);
	assert.deepEqual(Buffer.from(await pack.files[0].bytes()), first);
	assert.deepEqual(Buffer.from(await pack.files[1].bytes()), second);
	assert.deepEqual(await readFile(join(a.directory, 'assets/source.czar')), before);
	await assert.rejects(writeSharedAssets(out, original), /EEXIST/);
	await writeSharedAssets(join(root, 'again'), original);
	assert.deepEqual(original, [a, b]);
});

it('recompresses only Zstd textures, keeping the next member addressable and aliases identical', async (t) => {
	const root = await temporary(t);
	const block = Buffer.alloc(256 * 1024);
	for (let i = 0; i < block.length; i++) block[i] = ((i ** 2) >>> 8) ^ ((i % 127) * 7);
	const raw = Buffer.concat([block, block]);
	const original = zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: 1 } });
	const other = Buffer.alloc(4096, 9);
	const a = await scene(root, 'a', [original, other, original], [0, 1, 2]);
	for (const index of [0, 2]) {
		a.blobs[index].rawLength = raw.length;
		a.blobs[index].codec = BlobCodec.Zstd;
	}
	const out = join(root, 'out');
	await writeSharedAssets(out, [a], true);
	assert.deepEqual(await readdir(out), ['shared']);
	const [first, next, alias] = a.blobs;
	assert.deepEqual(alias, first);
	assert.equal(first.codec, BlobCodec.Zstd);
	assert.equal(first.rawLength, raw.length);
	assert.ok(first.length < original.length);
	const ref = a.manifest.archives[first.archive];
	assert.ok(ref.role === 'assets');
	const bytes = await readFile(join(out, ref.name));
	const stored = (b: BlobRecord) => bytes.subarray(ref.dataOffset + b.offset, ref.dataOffset + b.offset + b.length);
	assert.deepEqual(zstdDecompressSync(stored(first)), raw);
	assert.equal(next.codec, BlobCodec.None);
	assert.deepEqual(stored(next), other);
});

it('retains every sampled BC7 mip in a legacy Dijiang wave array, including the packed tail', async (t) => {
	const root = await temporary(t);
	const block = (n: number, byte: number) => Buffer.alloc(n, byte);
	const raw = Buffer.concat([block(64, 1), block(64, 2), block(16, 3), block(16, 4), block(16, 5), block(16, 6)]);
	const input = await scene(root, 'base01_lv001', [zstdCompressSync(raw)], [0]);
	input.blobs[0].rawLength = raw.length;
	input.blobs[0].codec = BlobCodec.Zstd;
	const wave: ReadyTexture = {
		status: 'ready', kind: '2d-array', format: 'bc7-rgba-unorm', width: 8, height: 8,
		depthOrArrayLayers: 2, mipCount: 3, sampler: 0, pieces: [{ blob: 0, firstLevel: 0, levelCount: 3 }],
	};
	const testCase = async (name: string, large: number, shared = false, recompress = true, id = 'base01_lv001') => {
		const a = structuredClone(input);
		a.manifest.scene.id = id;
		const config = (layer: number) => ({ values: { smallWaveNormalType: 0, largeWaveNormalType: layer } });
		const water = { global: { normalMaps: 0, sectors: [] }, configs: [config(0), config(large)] };
		const table = encodeTextureTable([{
			addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
			magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 1, mipBias: 0,
		}], shared ? [wave, wave] : [wave]);
		const members = new Map([
			[CORE_PATHS.water, zstdCompressSync(Buffer.from(JSON.stringify(water)))],
			[CORE_PATHS.textures, zstdCompressSync(table)],
		]);
		const dir = join(root, name);
		const packed = { ...a, members };
		await writeSharedAssets(dir, [packed], recompress);
		const entry = decodeTextureTable(zstdDecompressSync(members.get(CORE_PATHS.textures)!)).entry(0);
		const blob = a.blobs[0];
		const ref = a.manifest.archives[blob.archive];
		assert.ok(ref.role === 'assets');
		const bytes = await readFile(join(dir, ref.name));
		const at = ref.dataOffset + blob.offset;
		const decoded = zstdDecompressSync(bytes.subarray(at, at + blob.length));
		assert.equal(decoded.length, blob.rawLength);
		assert.deepEqual(entry, { ...wave, depthOrArrayLayers: large || shared || !recompress ? 2 : 1 });
		return decoded;
	};
	assert.deepEqual(await testCase('one', 0), Buffer.concat([block(64, 1), block(16, 3), block(16, 5)]));
	assert.deepEqual(await testCase('valley', 0, false, true, 'map01'), Buffer.concat([block(64, 1), block(16, 3), block(16, 5)]));
	assert.deepEqual(await testCase('river', 1, false, true, 'map01'), raw);
	assert.deepEqual(await testCase('hidden', 1), raw);
	assert.deepEqual(await testCase('shared', 0, true), raw);
	assert.deepEqual(await testCase('original', 0, false, false), raw);
});

it('rejects traversal, misaligned offsets and payload corruption without changing the tables', async (t) => {
	const root = await temporary(t);
	const input = await scene(root, 'a', [Buffer.from('texture')], [0]);
	const out = join(root, 'out');
	const badPath = structuredClone(input);
	badPath.manifest.archives[1].name = 'assets/../../other.czar';
	await assert.rejects(writeSharedAssets(out, [badPath]), /path/);
	const shifted = structuredClone(input);
	shifted.blobs[0].offset++;
	await assert.rejects(writeSharedAssets(out, [shifted]), /offset/);
	const file = join(input.directory, 'assets/source.czar');
	const data = await readFile(file);
	data[data.length - 1] ^= 1;
	await writeFile(file, data);
	const copy = structuredClone(input);
	await assert.rejects(writeSharedAssets(out, [input]), /checksum/);
	assert.deepEqual(input, copy);
});
