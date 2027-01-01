import { hash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { type FileHandle, mkdir, mkdtempDisposable, open, realpath } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { compareStrings } from '3d-data-builder/install/util/compare';
import type { BlobRecord } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind, blobPath } from '@endfield/noclip-format/blobs';
import {
	ARCHIVE_ID_LENGTH,
	type ArchiveInfo,
	archiveName,
	CORE_ARCHIVE_INDEX,
	CORE_PATHS,
	SHARED_ARCHIVE,
	webArchivePath,
	type PackageManifest,
} from '@endfield/noclip-format/manifest';
import { decodeTextureTable, encodeTextureTable } from '@endfield/noclip-format/texture-table';
import { textureLevelByteLength } from '@endfield/noclip-format/textures';
import type { WaterTable } from '@endfield/noclip-format/water';

import { encodeArchiveStream, openArchive, planArchive } from '@mary-ext/czar';
import { fromFileHandle } from '@mary-ext/czar/node';
import { packBlocks, packProbes } from './web-layout.ts';

/* oxlint-disable no-await-in-loop -- scan and write in physical order with one open source at a time */

const MAX_BYTES = 256 * 2 ** 20;
// A fixed-width member path, integer fields in the czar header and 16-byte alignment.
const ENTRY_BYTES = 256;

interface Scene {
	directory: string;
	manifest: Pick<PackageManifest, 'archives' | 'scene'>;
	blobs: BlobRecord[];
	members?: Map<string, Uint8Array>;
	layout?: { bc: Set<number>; ranks: number[] };
}

interface SourceBlob extends BlobRecord {
	/** Original two-layer lengths, one per mip in this wave texture piece. */
	waveLevels?: number[];
	bc?: boolean;
	rank?: number;
}

// The extractor already limits new water arrays to their referenced layers.
// Older ship and Valley exports predate that rule. A -5 bias can require the
// finest mip, so keep every authored block of the sampled layer instead.
const trimWaveArray = (scene: Scene, blobs: SourceBlob[]): Buffer | undefined => {
	if (scene.manifest.scene.id !== 'base01_lv001' && scene.manifest.scene.id !== 'map01') return;
	const water = scene.members?.get(CORE_PATHS.water);
	const textures = scene.members?.get(CORE_PATHS.textures);
	if (!water || !textures) return;
	const { global, configs }: WaterTable = JSON.parse(zstdDecompressSync(water).toString());
	if (!global || global.normalMaps === null || !configs.length) return;
	const id = global.normalMaps;
	if (
		[global.flowMap, global.causticMap, global.rainMap].includes(id) ||
		global.sectors.some((sector) => sector.texture === id) ||
		configs.some(({ values }) => values.smallWaveNormalType !== 0 || values.largeWaveNormalType !== 0)
	) return;

	const table = decodeTextureTable(zstdDecompressSync(textures));
	const entries = Array.from({ length: table.count }, (_, index) => table.entry(index)!);
	const wave = entries[id];
	if (
		wave?.status !== 'ready' || wave.kind !== '2d-array' || wave.format !== 'bc7-rgba-unorm' ||
		wave.depthOrArrayLayers !== 2 || !wave.pieces.length
	) return;
	// A blob can back other textures and several blobs can name the same archive member.
	const ids = new Set(wave.pieces.map((piece) => piece.blob));
	if (
		ids.size !== wave.pieces.length ||
		entries.some((entry) => entry !== wave && entry.status === 'ready' && entry.pieces.some((p) => ids.has(p.blob)))
	) return;
	for (const blob of ids) {
		const ref = blobs[blob];
		if (
			ref?.kind !== BlobKind.Texture || ref.codec !== BlobCodec.Zstd ||
			scene.manifest.archives[ref.archive]?.role !== 'assets' ||
			blobs.some((b) => b !== ref && b.archive === ref.archive && b.offset === ref.offset)
		) return;
	}
	for (const { blob, firstLevel, levelCount } of wave.pieces) {
		const levels = Array.from({ length: levelCount }, (_, i) => textureLevelByteLength(wave, firstLevel + i));
		if (levels.reduce((sum, size) => sum + size, 0) !== blobs[blob].rawLength) {
			throw new Error('invalid wave normal mip lengths');
		}
		blobs[blob].waveLevels = levels;
	}
	wave.depthOrArrayLayers = 1;
	return zstdCompressSync(encodeTextureTable(table.samplers, entries));
};

interface Member {
	file: string;
	position: number;
	size: number;
	crc32: number;
	digest: string;
	kind: BlobRecord['kind'];
	users: Map<number, BlobRecord[]>;
	rank: number;
}

const read = async (handle: FileHandle, position: number, size: number) => {
	const data = Buffer.allocUnsafe(size);
	let at = 0;
	while (at < size) {
		const { bytesRead } = await handle.read(data, at, size - at, position + at);
		if (!bytesRead) {
			throw new Error('short asset read');
		}
		at += bytesRead;
	}
	return data;
};

interface Scratch {
	file: string;
	handle: FileHandle;
	position: number;
}

// Recompress individual members so the whole scene need not fit in memory.
const smallerTexture = (data: Buffer, refs: SourceBlob[]) => {
	const { rawLength, waveLevels } = refs[0];
	if ((!waveLevels && data.length < 1024) || refs.some((ref) => ref.kind !== BlobKind.Texture ||
		ref.codec !== BlobCodec.Zstd || ref.rawLength !== rawLength)) return null;
	const decoded = zstdDecompressSync(data, { maxOutputLength: rawLength });
	if (decoded.length !== rawLength) throw new Error('invalid texture length');
	let raw = decoded;
	if (waveLevels) {
		// The tail stores both layers of each mip consecutively, including sub-block levels.
		let at = 0;
		raw = Buffer.concat(waveLevels.map((size) => {
			const layer = decoded.subarray(at, at + size / 2);
			at += size;
			return layer;
		}));
		refs[0].rawLength = raw.length;
	}
	const packed = zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: 19 } });
	if (!waveLevels && packed.length >= data.length) return null;
	if (!zstdDecompressSync(packed).equals(raw)) throw new Error('texture compression mismatch');
	return packed;
};

const scan = async (
	members: Map<string, Member>,
	scene: number,
	directory: string,
	info: Extract<ArchiveInfo, { role: 'assets' | 'irradiance' }>,
	records: SourceBlob[],
	scratch: Scratch | null,
	repack?: { cache?: string },
) => {
	const shared = repack && SHARED_ARCHIVE.test(info.name);
	const light = repack && info.role === 'irradiance' && /^irradiance\/[-\w]+\.czar$/.test(info.name);
	if (!light && !shared && !/^assets\/[\w.-]+\.czar$/.test(info.name)) {
		throw new Error('invalid source asset path: ' + info.name);
	}
	const file = await realpath(join(directory, webArchivePath(info.name)));
	const parent = shared ? join(dirname(directory), 'shared') : directory;
	if (!file.startsWith(parent + sep)) {
		throw new Error('asset outside scene directory: ' + file);
	}
	await using handle = await open(file, 'r');
	const reader = await fromFileHandle(handle);
	const archive = await openArchive(reader);
	if (reader.length !== info.size || archive.files[0]?.position !== info.dataOffset) {
		throw new Error('incorrect asset layout: ' + file);
	}
	const wanted = Map.groupBy(records, (record) => info.dataOffset + record.offset);
	for (const { position, size, crc32: checksum } of archive.files) {
		const refs = wanted.get(position);
		if (!refs) {
			continue;
		}
		wanted.delete(position);
		if (!size || size + ENTRY_BYTES > MAX_BYTES || refs.some((record) => record.length !== size)) {
			throw new Error('invalid asset length: ' + file);
		}
		const data = await read(handle, position, size);
		if (crc32(data) !== checksum) {
			throw new Error('asset checksum mismatch: ' + file);
		}
		let packed: Buffer | null = null;
		if (light) {
			if (!refs.every((ref) => ref.kind === BlobKind.Irradiance && ref.codec === refs[0].codec &&
				ref.rawLength === refs[0].rawLength)) throw new Error('inconsistent cell references');
			packed = packProbes(data, refs[0]);
		} else if (repack) {
			if (refs.every((ref) => ref.bc && ref.kind === BlobKind.Texture && ref.codec === refs[0].codec &&
				ref.rawLength === refs[0].rawLength)) packed = await packBlocks(data, refs[0], repack.cache);
		} else if (scratch) {
			packed = smallerTexture(data, refs);
		}
		if (repack && packed) {
			for (const ref of refs) ref.codec = light ? BlobCodec.ProbePlanes : BlobCodec.Bc7Planes;
		}
		const stored = { file, position, size, crc32: checksum };
		if (scratch && packed) {
			stored.file = scratch.file;
			stored.position = scratch.position;
			stored.size = packed.length;
			stored.crc32 = crc32(packed);
			await scratch.handle.writeFile(packed);
			scratch.position += packed.length;
		}
		const digest = hash('sha256', packed ?? data);
		const member = members.getOrInsertComputed(digest, () => ({
			...stored,
			digest,
			kind: refs[0].kind,
			rank: refs[0].rank ?? 0,
			users: new Map<number, BlobRecord[]>(),
		}));
		const uses = member.users.getOrInsertComputed(scene, () => []);
		for (const ref of refs) {
			ref.length = member.size;
			uses.push(ref);
		}
	}
	if (wanted.size) {
		throw new Error('asset offset does not point at a member: ' + file);
	}
};

// Keep the original ordering of adjacent mip levels. Include the full stored-byte hash
// in the head so even members with equal lengths and CRCs get distinct archive names.
const writePart = async (root: string, members: Member[], archives: ArchiveInfo[][], light?: string) => {
	const plan = planArchive(
		members.map((member, index) => ({
			...member,
			path: blobPath(member.digest, member.kind, index.toString(16).padStart(8, '0')),
		})),
	);
	if (plan.size > MAX_BYTES) {
		throw new Error('oversized shared archive');
	}
	const name = archiveName(light ?? 'shared/assets', null, hash('sha256', plan.head).slice(0, ARCHIVE_ID_LENGTH));
	let current: { file: string; handle: FileHandle } | undefined;
	const stream = encodeArchiveStream(plan, async function* ({ file, position, size, digest }) {
		if (current?.file !== file) {
			await current?.handle.close();
			current = { file, handle: await open(file, 'r') };
		}
		const data = await read(current.handle, position, size);
		if (hash('sha256', data) !== digest) {
			throw new Error('asset changed during packing: ' + file);
		}
		yield data;
	});
	try {
		await pipeline(stream, createWriteStream(join(root, name), { flags: 'wx' }));
	} finally {
		await current?.handle.close();
	}

	const dataOffset = plan.head.length;
	const scenes = new Set<number>();
	for (const member of members) {
		for (const id of member.users.keys()) scenes.add(id);
	}
	for (const scene of scenes) {
		const archive = archives[scene].length;
		archives[scene].push(light
			? { role: 'irradiance', name, size: plan.size, dataOffset }
			: { role: 'assets', name, size: plan.size, tile: null, dataOffset });
		for (const { source, position } of plan.segments) {
			for (const ref of source.users.get(scene) ?? []) {
				ref.archive = archive;
				ref.offset = position - dataOffset;
			}
		}
	}
};

/**
 * Pool stored assets across scenes. Replace archive lists and remap blob locations in place only
 * after writing every new archive. Keep the original files and all non-asset payloads untouched.
 *
 * @param root fresh staging directory, with no existing shared directory
 * @param scenes source directories and owned tables with delivery layers already applied
 * @param recompress try denser Zstd texture frames and trim provably unused wave layers
 * @throws {Error} on missing or inconsistent input, a changed member or an output collision
 */
export const writeSharedAssets = async (root: string, scenes: Scene[], recompress = false, repack?: { cache?: string }): Promise<void> => {
	await mkdir(root, { recursive: true });
	await using temp = recompress || repack ? await mkdtempDisposable(join(root, '.zstd-')) : null;
	const file = temp && join(temp.path, 'members');
	await using handle = file ? await open(file, 'wx') : null;
	const scratch = handle && file ? { file, handle, position: 0 } : null;
	const ordered = scenes.toSorted((a, b) => compareStrings(a.manifest.scene.id, b.manifest.scene.id));
	const members = new Map<string, Member>();
	const tables: SourceBlob[][] = ordered.map(({ blobs, layout }) => blobs.map((record, id) => ({
		...record, bc: layout?.bc.has(id), rank: layout?.ranks[id],
	})));
	const textureTables = recompress ? ordered.map((scene, i) => trimWaveArray(scene, tables[i])) : [];
	const archives: ArchiveInfo[][] = [];
	for (const [index, { directory, manifest }] of ordered.entries()) {
		if (manifest.archives[CORE_ARCHIVE_INDEX]?.role !== 'core') {
			throw new Error('missing core archive');
		}
		const base = await realpath(directory);
		const retained: ArchiveInfo[] = [];
		archives.push(retained);
		const groups = Map.groupBy(tables[index], (record) => record.archive);
		for (const [old, info] of manifest.archives.entries()) {
			const refs = groups.get(old);
			groups.delete(old);
			if (repack && info.role === 'irradiance' && refs) {
				// Preserve each lighting cell's original 512 m tile and archive role.
				const stem = /^(irradiance\/-?\d+_-?\d+)-[a-f0-9]+\.czar$/.exec(info.name)?.[1];
				if (!stem || !/^\w+$/.test(manifest.scene.id)) throw new Error('invalid irradiance stem');
				const cells = new Map<string, Member>();
				await scan(cells, index, base, info, refs, scratch, repack);
				const sceneRoot = join(root, manifest.scene.id);
				await mkdir(join(sceneRoot, 'irradiance'), { recursive: true });
				await writePart(sceneRoot, [...cells.values()], archives, stem);
				continue;
			}
			if (info.role === 'assets') {
				if (refs) {
					await scan(members, index, base, info, refs, scratch, repack);
				}
				continue;
			}
			for (const ref of refs ?? []) {
				ref.archive = retained.length;
			}
			retained.push(info);
		}
		if (groups.size) {
			throw new Error('blob references missing archive');
		}
	}

	// In a repack, group shared pieces by their likely use instead of fragmenting
	// a single view across every possible combination of owning scenes. The
	// corresponding boot tables use direct offsets only for archives with gaps.
	await mkdir(join(root, 'shared'));
	const groups = Map.groupBy(members.values(), (member) =>
		repack && member.users.size > 1 ? 'common' : [...member.users.keys()].join(','));
	const limit = repack ? 192 * 2 ** 20 : MAX_BYTES;
	for (const group of groups.values()) {
		if (repack) group.sort((a, b) => a.rank - b.rank);
		let first = 0;
		let bytes = 0;
		for (const [i, member] of group.entries()) {
			const budget = member.size + ENTRY_BYTES;
			if (bytes + budget > limit) {
				await writePart(root, group.slice(first, i), archives);
				first = i;
				bytes = 0;
			}
			bytes += budget;
		}
		await writePart(root, group.slice(first), archives);
	}

	for (const [index, { manifest, blobs }] of ordered.entries()) {
		manifest.archives = archives[index];
		const textures = textureTables[index];
		if (textures) ordered[index].members?.set(CORE_PATHS.textures, textures);
		for (const [id, ref] of tables[index].entries()) {
			blobs[id].archive = ref.archive;
			blobs[id].offset = ref.offset;
			blobs[id].length = ref.length;
			blobs[id].codec = ref.codec;
			blobs[id].rawLength = ref.rawLength;
		}
	}
};
