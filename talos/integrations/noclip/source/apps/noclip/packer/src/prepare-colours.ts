/** Optional colour transport. Keep all original v2 files for fallback. */
import { spawn } from 'node:child_process';
import { createHash, hash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { constants, crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { encodeArchiveStream, fromUint8Array, openArchive, planArchive } from '@mary-ext/czar';
import { decodeBlobTable } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import { externalTextures } from './external-textures.ts';
import { terrainNormals } from '@endfield/noclip-format/colour-layer';
import type { EnvironmentTable } from '@endfield/noclip-format/environment';
import {
	ARCHIVE_ID_LENGTH,
	archiveName,
	CORE_ARCHIVE,
	CORE_PATHS,
	validateManifest,
} from '@endfield/noclip-format/manifest';
import { decodeTextureTable } from '@endfield/noclip-format/texture-table';
import { AvifChannelKind, AvifTextureFlags, AvifTextureMode, encodeAvifTexture, type AvifChannelPayload } from '@endfield/noclip-format/avif-texture';
import { LookFlags, Slot } from '../../viewer/src/looks/look.ts';
import type { MaterialTable } from '@endfield/noclip-format/materials';
import { materialLooks } from '../../viewer/src/looks/material-looks.ts';

const [, , input, output, profile = 'balanced'] = process.argv;
if (!input || !output || !['balanced', 'compact', 'lean', 'surfaces', 'planes'].includes(profile) || process.argv.length > 5)
	throw new Error(
		'usage: prepare-colours.ts <native package> <new output directory> [balanced|compact|lean|surfaces|planes]',
	);
const lean = profile === 'lean';
const planes = profile === 'planes';
const surfaces = profile === 'surfaces' || planes;
const compact = lean || profile === 'compact';
const layer = surfaces ? 'surfaces' : 'colour';
// Decoding a BC7 map to RGBA8 costs four times the original GPU bytes.
// Require a larger saving before expanding the pool to cutouts, decals and sky.
const maxRatio = compact || surfaces ? 0.65 : 0.8;
if (existsSync(output)) throw new Error('Colour destination must be new');
const core = await readFile(join(input, CORE_ARCHIVE));
const archive = await openArchive(fromUint8Array(core));
const unpack = async (path: string) => zstdDecompressSync(await archive.get(path)!.bytes());
const manifest = validateManifest(JSON.parse((await unpack(CORE_PATHS.manifest)).toString()));
const blobs = decodeBlobTable(await archive.get(CORE_PATHS.blobs)!.bytes());
const table = decodeTextureTable(await unpack(CORE_PATHS.textures));
const materials: MaterialTable = JSON.parse((await unpack(CORE_PATHS.materials)).toString());
const looks = materialLooks(materials);
const allowed = new Set<number>();
const excluded = surfaces ? externalTextures(
	JSON.parse((await unpack(CORE_PATHS.environment)).toString()),
	archive.get(CORE_PATHS.water) ? JSON.parse((await unpack(CORE_PATHS.water)).toString()) : undefined,
	archive.get(CORE_PATHS.cloth) ? await unpack(CORE_PATHS.cloth) : undefined,
) : new Set<number>();
// Union channel requirements over every material reference. A layer
// coverage mask only reads red, but world-space parallax also reads GB.
const channels = new Map<number, number>();
const sky = new Set<number>();
if (compact) {
	const env: EnvironmentTable = JSON.parse((await unpack(CORE_PATHS.environment)).toString());
	for (const cloud of env.sections.cloud) {
		if (cloud?.cloudTexture != null) sky.add(cloud.cloudTexture);
	}
	for (const section of env.sections.celestial) {
		if (!section) continue;
		for (const planet of [section.planetConfig, section.talosAlphaConfig]) {
			const material = planet.skydomeDrawer.drawMaterial;
			if (material?.mainTexture != null) sky.add(material.mainTexture);
			if (material?.emissiveTexture != null) sky.add(material.emissiveTexture);
		}
	}
	for (const id of sky) allowed.add(id);
}
const preserveAlpha = new Set(sky);
for (const [index, look] of looks.entries()) {
	if (look.volumeTexture !== null) excluded.add(look.volumeTexture);
	const material = materials.entries[index];
	const surface = material.status === 'ready' ? material.surface : null;
	// Plain opaque Lit with only a base map cannot sample alpha for
	// clipping, emission, metallic or detail. Every use must agree.
	const rgbOnly =
		lean &&
		look.queue === 'opaque' &&
		look.flags === LookFlags.BaseMap &&
		surface?.kind === 'lit' &&
		surface.layout === 'plain' &&
		surface.blend === 'opaque' &&
		surface.alphaClip === null &&
		!surface.metallicFromBaseAlpha &&
		!surface.emission &&
		!surface.detail &&
		!surface.overlay &&
		!surface.trunk &&
		!surface.foliage;
	const baseColour =
		look.queue === 'opaque' ||
		(compact && (look.queue === 'cutout' || look.queue === 'cutoutOverlay' || look.queue === 'litDecal'));
	for (const [slot, id] of look.textures.entries()) {
		if (surfaces && id !== null) {
			// Only opt in known linear inputs. Mixed use, alpha-tested
			// normals and arbitrary effect/vertex data remain native.
			const mask = slot === Slot.TriMask || slot === Slot.OverlayMask;
			const safe = (look.queue === 'opaque' || look.queue === 'cutout') &&
				surface?.kind === 'lit' && (!(look.flags & LookFlags.AlphaNormal) || (planes && mask)) &&
				(slot === Slot.Normal || slot === Slot.Mask || slot === Slot.TriMask || slot === Slot.OverlayMask);
			(safe ? allowed : excluded).add(id);
			if (safe && planes) {
				const red = slot === Slot.OverlayMask && (look.flags & LookFlags.LayerBlend) !== 0;
				channels.set(id, Math.max(channels.get(id) ?? 0, red ? 1 : mask ? 3 : 4));
			}
			continue;
		}
		if (id !== null && !rgbOnly) preserveAlpha.add(id);
		if (id !== null) (slot === Slot.Base && baseColour ? allowed : excluded).add(id);
	}
}
const uses = new Uint32Array(blobs.length);
for (let i = 0; i < table.count; i++) {
	for (let p = 0; p < table.pieceCount(i); p++) uses[table.pieceBlob(i, p)]++;
}
const ids = [...allowed]
	.filter((id) => {
		const t = table.entry(id);
		return (
			!excluded.has(id) &&
			t?.status === 'ready' &&
			t.kind === '2d' &&
			t.format === (surfaces ? 'bc7-rgba-unorm' : 'bc7-rgba-unorm-srgb') &&
			((t.pieces.length > 1 && Math.max(t.width, t.height) <= 2048) ||
				(sky.has(id) && t.width * t.height <= 4096 * 2048)) &&
			t.pieces.every(
				({ blob }) => uses[blob] === 1 && blobs[blob].kind === BlobKind.Texture && blobs[blob].archive !== 0,
			)
		);
	})
	.sort((a, b) => a - b);

// All layers of a terrain array must use one GPU format. Treat its unique
// normals as one job so rejection falls back for the entire array.
const splat = manifest.terrain?.splat;
const terrain = surfaces && splat && splat.textureFormat !== 'rgba8' && splat.normal.length &&
	splat.normal.every(id => !splat.diffuse.includes(id) && uses[id] === 0 &&
		blobs[id].kind === BlobKind.TerrainLayer && blobs[id].archive !== 0)
	? { status: 'ready' as const, ...terrainNormals(splat) }
	: null;
if (terrain) ids.push(table.count);
const lookup = (id: number) => id === table.count ? terrain : table.entry(id);
const handles = new Map<number, ReturnType<typeof open>>();
async function* jobs() {
	for (const id of ids) {
		const t = lookup(id);
		if (t?.status !== 'ready') throw new Error('invalid texture');
		const pieces = [];
		const buffers = [];
		let bytes = 0;
		for (const piece of t.pieces) {
			const b = blobs[piece.blob];
			const file = manifest.archives[b.archive];
			if (file.role === 'core' || file.name.split('/').includes('..')) throw new Error('invalid shard');
			const fd = await handles.getOrInsertComputed(b.archive, () => open(join(input, file.name), 'r'));
			const buffer = Buffer.alloc(b.length);
			if ((await fd.read(buffer, 0, b.length, file.dataOffset + b.offset)).bytesRead !== b.length)
				throw new Error('truncated colour piece');
			const raw = b.codec === BlobCodec.Zstd ? zstdDecompressSync(buffer) : buffer;
			if (raw.length !== b.rawLength) throw new Error('invalid colour length');
			pieces.push([
				Math.max(1, t.width >> piece.firstLevel),
				Math.max(1, t.height >> piece.firstLevel),
				piece.levelCount,
				raw.length,
			]);
			buffers.push(raw);
			bytes += b.length;
		}
		yield Buffer.from(JSON.stringify([id, pieces, bytes * maxRatio, channels.get(id) ?? 4]) + '\n');
		yield* buffers;
	}
}

const target = resolve(output);
await mkdir(dirname(target), { recursive: true });
const temp = await mkdtemp(target + '.partial-');
const proc = spawn('python3', [join(import.meta.dirname, 'colour-worker.py'), temp, profile], {
	stdio: ['pipe', 'pipe', 'inherit'],
});
const finished = new Promise<void>((ok, fail) => {
	proc.once('error', fail);
	proc.once('close', (code) => (code === 0 ? ok() : fail(new Error('encoder exit ' + code))));
});
const records: number[][] = [];
const files: { path: string; size: number; crc32: number }[] = [];
const histogram = new Float64Array(256);
const counts: Record<string, number> = {};
const qualities: Record<string, number> = {};
const rgbOnlyIds: number[] = [];
const redOnly: number[] = [];
let processed = 0;
let original = 0;
async function results() {
	for await (const line of createInterface({ input: proc.stdout! })) {
		const [id, status, lengths, errors, selected]: [number, string, number[], number[], number[]] =
			JSON.parse(line);
		if (id !== ids[processed++]) throw new Error('unexpected encoder result');
		if (processed % 200 === 0) console.log(processed, '/', ids.length, counts);
		counts[status] = (counts[status] ?? 0) + 1;
		if (status !== 'ok') continue;
		const t = lookup(id);
		if (t?.status !== 'ready' || lengths.length !== (surfaces ? 4 : 2) * t.pieces.length || errors.length !== 256)
			throw new Error('invalid encoder output');
		const path = join(temp, String(id));
		const bytes = await readFile(path);
		await rm(path);
		const row = [id];
		const encoded = [];
		let stored = 0;
		let at = 0;
		for (const [index, p] of t.pieces.entries()) {
			if (surfaces) {
				const channel = (c: number): AvifChannelPayload => {
					const size = lengths[4 * index + c];
					const data = bytes.subarray(at, at + size);
					at += size;
					return size === 1 ? { kind: AvifChannelKind.Constant, value: data[0] } : { kind: AvifChannelKind.Avif, data };
				};
				const data = encodeAvifTexture({
					mode: AvifTextureMode.SplitChannels,
					flags: AvifTextureFlags.StackedMips | (channels.get(id) === 1 ? AvifTextureFlags.RedOnly : 0),
					width: Math.max(1, t.width >> p.firstLevel), height: Math.max(1, t.height >> p.firstLevel),
					slices: 1, levelCount: p.levelCount, levels: [[channel(0), channel(1), channel(2), channel(3)]],
				});
				encoded.push(data);
				row.push(data.byteLength);
				stored += blobs[p.blob].length;
				continue;
			}
			const level = bytes.subarray(at, at + lengths[2 * index]);
			at += level.length;
			const alpha = bytes.subarray(at, at + lengths[2 * index + 1]);
			at += alpha.length;
			if (!preserveAlpha.has(id)) alpha.fill(255);
			const mask = zstdCompressSync(alpha, {
				params: { [constants.ZSTD_c_compressionLevel]: compact ? 10 : 5 },
			});
			const data = encodeAvifTexture({
				mode: AvifTextureMode.RgbPlusAlpha,
				flags: AvifTextureFlags.StackedMips,
				width: Math.max(1, t.width >> p.firstLevel),
				height: Math.max(1, t.height >> p.firstLevel),
				slices: 1,
				levelCount: p.levelCount,
				levels: [[level, mask]],
			});
			encoded.push(data);
			row.push(data.byteLength);
			stored += blobs[p.blob].length;
		}
		if (at !== bytes.length) throw new Error('mismatched encoder bytes');
		if (encoded.reduce((s, b) => s + b.length, 0) > stored * maxRatio) {
			counts.ok--;
			counts.size = (counts.size ?? 0) + 1;
			continue;
		}
		// Bound memory by the current texture. The completed map can exceed a gigabyte.
		for (const data of encoded) {
			const path = String(files.length).padStart(8, '0') + '.avif';
			await writeFile(join(temp, path), data);
			files.push({ path, size: data.length, crc32: crc32(data) });
		}
		original += stored;
		if (channels.get(id) === 1) redOnly.push(id);
		if (!surfaces && !preserveAlpha.has(id)) rgbOnlyIds.push(id);
		for (const q of selected) qualities[q] = (qualities[q] ?? 0) + 1;
		for (const [k, n] of errors.entries()) histogram[k] += n;
		records.push(row);
	}
}
try {
	await Promise.all([pipeline(jobs(), proc.stdin!), results(), finished]);
	if (processed !== ids.length) throw new Error('missing colour results');
	if (files.length) {
		const plan = planArchive(files);
		const dataOffset = plan.head.length;
		const name = archiveName('assets/' + layer, null, hash('sha256', plan.head).slice(0, ARCHIVE_ID_LENGTH));
		await mkdir(join(temp, 'assets'));
		const digest = createHash('sha256');
		const stream = encodeArchiveStream(plan, async function* (file) {
			const path = join(temp, file.path);
			yield await readFile(path);
			await rm(path);
		});
		await pipeline(
			stream,
			async function* (chunks) {
				for await (const chunk of chunks) {
					digest.update(chunk);
					yield chunk;
				}
			},
			createWriteStream(join(temp, name), { flags: 'wx' }),
		);
		const info = { name, size: plan.size, sha256: digest.digest('hex'), dataOffset, records,
			...(redOnly.length ? { redOnly } : {}) };
		await writeFile(join(temp, surfaces ? 'surfaces.json' : 'colours.json'), JSON.stringify({ coreSha256: hash('sha256', core), info }));
	} else {
		await writeFile(
			join(temp, surfaces ? 'surfaces.json' : 'colours.json'),
			JSON.stringify({ coreSha256: hash('sha256', core), info: null }),
		);
	}
	const stats = {
		profile,
		maxRatio,
		qualities,
		rgbOnlyIds,
		counts,
		original,
		encoded: files.reduce((s, f) => s + f.size, 0),
		histogram: [...histogram],
	};
	await writeFile(join(temp, 'errors.json'), JSON.stringify(stats));
	console.log(manifest.scene.id, counts, original, stats.encoded);
	await rename(temp, target);
} finally {
	proc.kill();
	for (const handle of handles.values()) await (await handle).close();
	await rm(temp, { recursive: true, force: true });
}
