import { createHash, hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants, crc32, zstdDecompressSync } from 'node:zlib';

import { decodeBlobTable, encodeBlobTable, type BlobRecord } from '@endfield/noclip-format/blob-table';
import { BlobKind } from '@endfield/noclip-format/blobs';
import {
	BOOT_COLUMNS,
	BOOT_GEOMETRIES,
	BOOT_INFO,
	bootColumns,
	restoreBootOffsets,
	validateBoot,
	type BootInfo,
} from '@endfield/noclip-format/boot';
import { decodeClothTable, type ClothPages } from '@endfield/noclip-format/cloth';
import { applyColourLayer, isColourLayer, layerKinds, terrainNormals, type LayerKind, type ColourLayer } from '@endfield/noclip-format/colour-layer';
import { align16 } from '@endfield/noclip-format/container';
import { decodeTextureTable } from '@endfield/noclip-format/texture-table';
import { parseAvifTexture, AvifTextureFlags, AvifTextureMode } from '@endfield/noclip-format/avif-texture';
import { decodeGeometryTable, encodeGeometryIndex } from '@endfield/noclip-format/geometry-table';
import {
	ARCHIVE_ID_LENGTH,
	archiveName,
	BOOT_ARCHIVE,
	BOOT_BROTLI,
	CORE_ARCHIVE_INDEX,
	CORE_BROTLI,
	CORE_PATHS,
	SHARED_ARCHIVE,
	type PackageManifest,
} from '@endfield/noclip-format/manifest';
import { ContentKind, decodeTree } from '@endfield/noclip-format/tree';

import { encodeArchive, fromUint8Array, openArchive, planArchive } from '@mary-ext/czar';

interface Member {
	path: string;
	data: Uint8Array;
}

const verifyLayer = async (path: string, layer: ColourLayer) => {
	const digest = createHash('sha256');
	let size = 0;
	for await (const bytes of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
		size += bytes.length;
		digest.update(bytes);
	}
	if (digest.digest('hex') !== layer.sha256 || size !== layer.size) throw new Error('texture digest mismatch: ' + path);
};

// in blob id order, most mip pieces follow the previous member of the same archive. use the
// signed distance to that next rank, including negative deltas and shared physical members.
const ranked = (blobs: readonly BlobRecord[], manifest: PackageManifest, info: BootInfo): Uint8Array => {
	const records = blobs.map((record) => ({ ...record }));
	for (const [id, group] of Map.groupBy(records, (record) => record.archive)) {
		const ranks = new Map<number, number>();
		let end = 0;
		let dense = true;
		for (const record of group.toSorted((a, b) => a.offset - b.offset)) {
			if (!ranks.has(record.offset)) {
				if (record.offset !== end) dense = false;
				end = record.offset + align16(record.length);
				ranks.set(record.offset, ranks.size);
			}
		}
		const archive = manifest.archives[id];
		if (!dense && archive?.role === 'assets' && SHARED_ARCHIVE.test(archive.name)) {
			info.version = 2;
			(info.sparse ??= []).push(id);
			continue;
		}
		let next = 0;
		for (const record of group) {
			const rank = ranks.get(record.offset)!;
			const delta = rank - next;
			record.offset = ((delta << 1) ^ (delta >> 31)) >>> 0;
			next = rank + 1;
		}
	}
	const encoded = encodeBlobTable(records);
	// a different alignment, missing member or non-blob prefix must never silently shift a range.
	restoreBootOffsets(records, info.sparse);
	for (const [index, record] of records.entries()) {
		if (record.offset !== blobs[index].offset) {
			throw new Error(`cannot represent archive ${record.archive} member ${index} by rank`);
		}
	}
	return encoded;
};

// the two coarsest height levels cover the whole scene, keeping terrain refinement independent of
// a first round trip. small indoor scenes with one always-visible block gain nothing from splitting it.
const pinnedBlobs = (manifest: PackageManifest, tree: ReturnType<typeof decodeTree>): Set<number> => {
	const pinned = new Set<number>();
	const levels = manifest.terrain?.levels.slice(0, 2) ?? [];
	for (const node of tree.nodes) {
		if (levels.includes(node.level)) {
			for (let i = node.refFirst; i < node.refFirst + node.refCount; i++) {
				const ref = tree.refs[i];
				if (ref.kind === ContentKind.TerrainHeights) {
					pinned.add(ref.blob);
				}
			}
		}
	}
	if (tree.global.length === 1 && manifest.states.groups[tree.global[0].group].condition === null) {
		pinned.add(tree.global[0].blob);
	}
	return pinned;
};

const plan = (files: Member[]) =>
	planArchive(files.map((file) => ({ ...file, size: file.data.byteLength, crc32: crc32(file.data) })));

/**
 * build a transport without touching the complete core, the cached transcodes or their scene generation.
 *
 * @param bytes linked core archive
 * @param manifest manifest from the same package
 * @param clothPages optional progressive simulation groups
 * @returns boot archive and any content-named layer it references
 * @throws {Error} for malformed package members or an unrepresentable index
 */
const buildBoot = async (
	bytes: Uint8Array<ArrayBuffer>,
	manifest: PackageManifest,
	clothPages?: ClothPages,
	layers: Partial<Record<LayerKind, ColourLayer>> = {},
) => {
	const core = await openArchive(fromUint8Array(bytes));
	const members = new Map<string, Uint8Array>();
	await Promise.all(
		core.files.map(async (file) => {
			members.set(file.path, await file.bytes());
		}),
	);
	const get = (path: string): Uint8Array => {
		const data = members.get(path);
		if (!data) {
			throw new Error(`missing core member ${path}`);
		}
		return data;
	};
	const blobs = decodeBlobTable(get(CORE_PATHS.blobs));
	if (layerKinds.some(kind => layers[kind])) {
		const textures = decodeTextureTable(zstdDecompressSync(get(CORE_PATHS.textures)));
		const converted = blobs.slice();
		const splat = structuredClone(manifest.terrain?.splat);
		for (const kind of layerKinds) {
			const layer = layers[kind];
			if (layer) applyColourLayer(layer, -1, textures, converted, kind, splat);
		}
	}
	const pinned = pinnedBlobs(manifest, decodeTree(get(CORE_PATHS.tree)));
	const early: Member[] = [];
	const late: Member[] = [];
	const byOffset = new Map(core.files.map((file) => [file.position - core.files[0].position, file]));
	const ids = new Map<string, number[]>();
	for (const [id, blob] of blobs.entries()) {
		if (blob.archive !== CORE_ARCHIVE_INDEX) {
			continue;
		}
		const file = byOffset.get(blob.offset);
		if (!file || !file.path.startsWith('blobs/') || file.size !== blob.length) {
			throw new Error(`invalid core blob ${id}`);
		}
		ids.getOrInsertComputed(file.path, () => []).push(id);
	}
	for (const [path, indices] of ids) {
		const kind = blobs[indices[0]].kind;
		const defer =
			(kind === BlobKind.Instances || kind === BlobKind.TerrainHeights || kind === BlobKind.TerrainSurface) &&
			!indices.some((id) => pinned.has(id));
		(defer ? late : early).push({ path, data: get(path) });
	}

	const info: BootInfo = { version: 1, coreSha256: hash('sha256', bytes), clothPages, ...layers };
	if (
		clothPages &&
		decodeClothTable(zstdDecompressSync(get(CORE_PATHS.cloth))).cloths.length !== clothPages.clothCount
	) {
		throw new Error('cloth page count disagrees with the package');
	}
	const effects = [CORE_PATHS.particles, CORE_PATHS.luts]
		.filter((path) => members.has(path))
		.map((path) => ({ path, data: get(path) }));
	// one bounded range installs the table and all its LUTs together. avoid another request for tiny tables.
	if (effects.reduce((total, file) => total + file.data.byteLength, 0) >= 64 * 1024) {
		late.push({ path: 'effects.czar', data: encodeArchive(effects) });
		for (const file of effects) {
			members.delete(file.path);
		}
	}

	// fixed paths sort after blobs/ and cannot affect offsets relative to the first member.
	const layer = late.length ? encodeArchive(late) : null;
	for (const [index, files] of [early, late].entries()) {
		if (!files.length) {
			continue;
		}
		const layout = plan(files);
		if (files === late && layer) {
			const name = archiveName(
				'assets/coarse',
				null,
				hash('sha256', layout.head).slice(0, ARCHIVE_ID_LENGTH),
			);
			info.layer = {
				name,
				dataOffset: layout.head.length,
				size: layer.byteLength,
				sha256: hash('sha256', layer),
			};
		}
		for (const { source, position } of layout.segments) {
			if (source.path === 'effects.czar') {
				info.particles = { offset: position, length: source.size, sha256: hash('sha256', source.data) };
				continue;
			}
			for (const id of ids.get(source.path)!) {
				blobs[id].archive = index === 0 ? CORE_ARCHIVE_INDEX : manifest.archives.length;
				blobs[id].offset = position - layout.head.length;
			}
		}
	}

	const encodedBlobs = ranked(blobs, manifest, info);
	const tables: Member[] = [{ path: BOOT_INFO, data: Buffer.from(JSON.stringify(info)) }];
	for (const [path, data] of members) {
		if (path.startsWith('blobs/')) {
			continue;
		}
		if (path === CORE_PATHS.geometries) {
			const geometry = decodeGeometryTable(zstdDecompressSync(data));
			tables.push({ path: BOOT_GEOMETRIES, data: encodeGeometryIndex(geometry) });
		} else if (BOOT_COLUMNS.has(path)) {
			const raw =
				path === CORE_PATHS.blobs ? encodedBlobs : path.endsWith('.zst') ? zstdDecompressSync(data) : data;
			tables.push({ path: path + '.columns', data: bootColumns(raw, 'pack') });
		} else {
			tables.push({ path, data });
		}
	}
	return { boot: encodeArchive([...early, ...tables]), layer, info };
};

/** The GPU probe cache has a single format, so convert a complete set or refuse the layer. */
const packProbes = async (src: string, directory: string, core: Uint8Array<ArrayBuffer>, ids: unknown) => {
	const archive = await openArchive(fromUint8Array(core));
	const table = decodeTextureTable(zstdDecompressSync(await archive.get(CORE_PATHS.textures)!.bytes()));
	const files: Member[] = [];
	const records: number[][] = [];
	for (let id = 0; id < table.count; id++) {
		const entry = table.entry(id);
		if (entry?.status !== 'ready' || entry.kind !== 'cube' || entry.format !== 'bc6h-rgb-ufloat') continue;
		if (!Array.isArray(ids) || ids[records.length] !== id) throw new Error('incomplete cubemap set');
		const row = [id];
		for (const piece of entry.pieces) {
			const data = await readFile(join(src, piece.blob + '.bin'));
			const header = parseAvifTexture(data);
			if (header.mode !== AvifTextureMode.HdrLogRgb || header.flags !== 0 || header.slices !== 6 ||
				header.levelCount !== piece.levelCount || header.width !== Math.max(1, entry.width >> piece.firstLevel) ||
				header.height !== Math.max(1, entry.height >> piece.firstLevel)) throw new Error('invalid probe layout');
			files.push({ path: String(files.length).padStart(8, '0') + '.avif', data });
			row.push(data.length);
		}
		records.push(row);
	}
	if (!Array.isArray(ids) || ids.length !== records.length) throw new Error('invalid probe count');
	if (!files.length) return undefined;
	const layout = plan(files);
	const name = archiveName('assets/probes', null, hash('sha256', layout.head).slice(0, ARCHIVE_ID_LENGTH));
	const data = encodeArchive(files);
	await mkdir(join(directory, 'assets'), { recursive: true });
	await writeFile(join(directory, name), data, { flag: 'wx' });
	return { name, size: data.length, sha256: hash('sha256', data), dataOffset: layout.head.length, records };
};

/** Bind independently prepared layers to exactly the same original package. */
export const writeBoot = async (
	directory: string,
	bytes: Uint8Array<ArrayBuffer>,
	manifest: PackageManifest,
	clothPages?: ClothPages,
	dirs: Partial<Record<LayerKind, string>> = {},
): Promise<string> => {
	const layers: Partial<Record<LayerKind, ColourLayer>> = {};
	for (const kind of layerKinds) {
		const src = dirs[kind];
		if (!src) continue;
		const input: unknown = JSON.parse(await readFile(join(src, kind + '.json'), 'utf8'));
		if (!input || typeof input !== 'object' || !('coreSha256' in input) ||
			input.coreSha256 !== hash('sha256', bytes)) throw new Error('invalid source binding: ' + kind);
		if (kind === 'probes') {
			layers.probes = await packProbes(src, directory, bytes, 'ids' in input ? input.ids : null);
			continue;
		}
		if (!('info' in input) || (input.info !== null && !isColourLayer(input.info, kind)))
			throw new Error('invalid layer: ' + kind);
		if (input.info) {
			const target = join(directory, input.info.name);
			await mkdir(dirname(target), { recursive: true });
			await link(join(src, input.info.name), target);
			await verifyLayer(target, input.info);
			layers[kind] = input.info;
		}
	}
	const { boot, layer, info } = await buildBoot(bytes, manifest, clothPages, layers);
	if (info.layer && layer) {
		const target = join(directory, info.layer.name);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, layer, { flag: 'wx' });
	}
	await writeFile(join(directory, BOOT_ARCHIVE), boot, { flag: 'wx' });
	await writeFile(
		join(directory, BOOT_BROTLI),
		brotliCompressSync(boot, {
			params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
		}),
		{ flag: 'wx' },
	);
	return hash('sha256', boot);
};

/**
 * @param directory package in an immutable OEM release
 * @param coreSha256 trusted decoded core digest
 * @param bootSha256 trusted decoded boot digest
 * @returns additional transport archives and decoded file sizes for the release audit
 * @throws {Error} on a damaged transport, stale layer or wrong core binding
 */
export const checkBoot = async (directory: string, coreSha256: string, bootSha256: string) => {
	const boot = await readFile(join(directory, BOOT_ARCHIVE));
	if (
		hash('sha256', boot) !== bootSha256 ||
		!brotliDecompressSync(await readFile(join(directory, BOOT_BROTLI))).equals(boot) ||
		hash('sha256', brotliDecompressSync(await readFile(join(directory, CORE_BROTLI)))) !== coreSha256
	) {
		throw new Error(`boot or Brotli digest mismatch in ${directory}`);
	}
	const archive = await openArchive(fromUint8Array(boot));
	const descriptor = archive.get(BOOT_INFO);
	if (!descriptor) {
		throw new Error('missing boot descriptor');
	}
	const info = validateBoot(JSON.parse(new TextDecoder().decode(await descriptor.bytes())), coreSha256);
	const members = archive.get(CORE_PATHS.blobs + '.columns');
	if (!members) {
		throw new Error(`missing boot member table in ${directory}`);
	}
	const blobs = decodeBlobTable(bootColumns(await members.bytes(), 'unpack'));
	restoreBootOffsets(blobs, info.sparse);
	const data = await archive.get(CORE_PATHS.textures + '.columns')!.bytes();
	const textures = decodeTextureTable(bootColumns(data, 'unpack'));
	const manifest: PackageManifest = JSON.parse(zstdDecompressSync(await archive.get(CORE_PATHS.manifest)!.bytes()).toString());
	const converted = blobs.slice();
	let layerCount = 0, layerBytes = 0;
	for (const kind of layerKinds) {
		const layer = info[kind];
		if (!layer) continue;
		const path = join(directory, layer.name);
		await verifyLayer(path, layer);
		await using file = await open(path);
		const splat = manifest.terrain?.splat;
		applyColourLayer(layer, -1, textures, converted, kind, splat);
		const expected = kind === 'probes' ? AvifTextureMode.HdrLogRgb :
			kind === 'surfaces' ? AvifTextureMode.SplitChannels : AvifTextureMode.RgbPlusAlpha;
		for (const [id] of layer.records) {
			const t = id === textures.count && splat ? terrainNormals(splat) : textures.entry(id);
			if (!t || !('pieces' in t)) throw new Error('missing texture');
			for (const p of t.pieces) {
				const b = converted[p.blob];
				const start = layer.dataOffset + b.offset;
				const bytes = Buffer.alloc(b.length);
				if ((await file.read(bytes, 0, b.length, start)).bytesRead !== b.length) throw new Error('short layer read');
				const header = parseAvifTexture(bytes);
				const single = 'format' in t && t.format === 'r8unorm';
				const flags = kind === 'probes' ? 0 : AvifTextureFlags.StackedMips | (single ? AvifTextureFlags.RedOnly : 0);
				if (header.mode !== expected || header.flags !== flags ||
					header.slices !== (kind === 'probes' ? 6 : 1) || header.levelCount !== p.levelCount ||
					header.width !== Math.max(1, t.width >> p.firstLevel) ||
					header.height !== Math.max(1, t.height >> p.firstLevel)) throw new Error('invalid ' + kind + ' mip layout');
			}
		}
		layerCount++;
		layerBytes += layer.size;
	}
	if (info.layer) {
		const layer = await readFile(join(directory, info.layer.name));
		if (layer.byteLength !== info.layer.size || hash('sha256', layer) !== info.layer.sha256) {
			throw new Error(`boot layer digest mismatch in ${directory}`);
		}
	}
	if (info.clothPages) {
		const table = archive.get(CORE_PATHS.cloth);
		if (
			!table ||
			decodeClothTable(zstdDecompressSync(await table.bytes())).cloths.length !== info.clothPages.clothCount
		) {
			throw new Error(`cloth page count mismatch in ${directory}`);
		}
		const cloth = await readFile(join(directory, info.clothPages.name));
		if (
			cloth.byteLength !== info.clothPages.size ||
			hash('sha256', cloth) !== info.clothPages.sha256 ||
			info.clothPages.groups.some(
				(group) => hash('sha256', cloth.subarray(group.offset, group.offset + group.length)) !== group.sha256,
			)
		) {
			throw new Error(`cloth page digest mismatch in ${directory}`);
		}
	}
	return {
		blobs,
		info,
		archives: 1 + Number(!!info.layer) + Number(!!info.clothPages) + layerCount,
		bytes: boot.byteLength + (info.layer?.size ?? 0) + (info.clothPages?.size ?? 0) + layerBytes,
	};
};
