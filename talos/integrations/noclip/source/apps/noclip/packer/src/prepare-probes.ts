/** Optional HDR cubemap transport for a native package. Keep prefiltered roughness levels intact. */
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { decodeBlobTable } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import { CORE_ARCHIVE, CORE_PATHS, validateManifest } from '@endfield/noclip-format/manifest';
import { decodeTextureTable } from '@endfield/noclip-format/texture-table';
import { textureLevelLayout } from '@endfield/noclip-format/textures';

import { fromUint8Array, openArchive } from '@mary-ext/czar';

import { AvifWorkerPool, encodeProbe } from './optimize-package.ts';

const [, , input, output] = process.argv;
if (!input || !output || process.argv.length !== 4) {
	throw new Error('usage: prepare-probes.ts <native package> <new output directory>');
}
const target = resolve(output);
if (existsSync(target)) throw new Error('Probe destination must be new');
const core = await readFile(join(input, CORE_ARCHIVE));
const archive = await openArchive(fromUint8Array(core));
const unpack = async (path: string) => zstdDecompressSync(await archive.get(path)!.bytes());
const manifest = validateManifest(JSON.parse((await unpack(CORE_PATHS.manifest)).toString()));
const blobs = decodeBlobTable(await archive.get(CORE_PATHS.blobs)!.bytes());
const textures = decodeTextureTable(await unpack(CORE_PATHS.textures));

const ids: number[] = [];
const used = new Set<number>();
for (let id = 0; id < textures.count; id++) {
	const entry = textures.entry(id);
	if (entry?.status !== 'ready' || entry.kind !== 'cube' || entry.format !== 'bc6h-rgb-ufloat') continue;
	let level = entry.mipCount;
	for (const p of entry.pieces) {
		level -= p.levelCount;
		if (level !== p.firstLevel || used.has(p.blob)) throw new Error('inconsistent or shared probe piece');
		used.add(p.blob);
	}
	if (level || !entry.mipCount) throw new Error('incomplete probe chain');
	ids.push(id);
}
for (let id = 0; id < textures.count; id++) {
	const entry = textures.entry(id);
	if (entry?.status !== 'ready' || (entry.kind === 'cube' && entry.format === 'bc6h-rgb-ufloat')) continue;
	if (entry.pieces.some((p) => used.has(p.blob))) throw new Error('probe data shared with another texture');
}

await mkdir(dirname(target), { recursive: true });
const temp = await mkdtemp(target + '.partial-');
const pool = new AvifWorkerPool(1);
let original = 0;
let encoded = 0;
try {
	// All probes in the same reflection atlas must use the same GPU format.
	// Process sequentially so that even large environment cubes have bounded memory.
	for (const id of ids) {
		const entry = textures.entry(id);
		if (entry?.status !== 'ready') throw new Error('missing probe');
		for (const piece of entry.pieces) {
			const b = blobs[piece.blob];
			const file = manifest.archives[b.archive];
			if (
				file.role === 'core' ||
				file.name.split('/').includes('..') ||
				b.kind !== BlobKind.Texture ||
				(b.codec !== BlobCodec.None && b.codec !== BlobCodec.Zstd)
			)
				throw new Error('invalid probe source');
			await using fd = await open(join(input, file.name), 'r');
			const stored = Buffer.alloc(b.length);
			if ((await fd.read(stored, 0, b.length, file.dataOffset + b.offset)).bytesRead !== b.length) {
				throw new Error('truncated probe piece');
			}
			const raw = b.codec === BlobCodec.Zstd ? zstdDecompressSync(stored) : stored;
			if (raw.length !== b.rawLength) throw new Error('incorrect probe byte length');
			const { width, height, depthOrArrayLayers: slices } = textureLevelLayout(entry, piece.firstLevel);
			const data = await encodeProbe(
				raw,
				{ width, height, slices, levelCount: piece.levelCount },
				pool,
				86,
				8,
			);
			await writeFile(join(temp, piece.blob + '.bin'), data, { flag: 'wx' });
			original += b.length;
			encoded += data.byteLength;
		}
	}
	await writeFile(join(temp, 'probes.json'), JSON.stringify({ coreSha256: hash('sha256', core), ids }));
	await rename(temp, target);
	console.log(
		JSON.stringify({ scene: manifest.scene.id, textures: ids.length, pieces: used.size, original, encoded }),
	);
} finally {
	pool.close();
	await rm(temp, { recursive: true, force: true });
}
