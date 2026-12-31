/** Build a self-contained HTTP release from a verified OEM preview, without modifying its sources. */
import { createHash, hash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { decodeBlobTable, encodeBlobTable } from '@endfield/noclip-format/blob-table';
import { BlobCodec } from '@endfield/noclip-format/blobs';
import { applyColourLayer, layerKinds } from '@endfield/noclip-format/colour-layer';
import {
	AUTHORED_AVIF,
	BC7_PLANES,
	PROBE_PLANES,
	WEB_FEATURES,
	CORE_ARCHIVE,
	CORE_BROTLI,
	CORE_PATHS,
	SHARED_ASSETS,
	validateManifest,
} from '@endfield/noclip-format/manifest';
import { isNavigation, matchesNavigation } from '@endfield/noclip-format/navigation';
import { companionStates, isCatalog, isCompanion, validFocus, type Catalog, type Companion } from '@endfield/noclip-format/oem';
import type { StatesInfo } from '@endfield/noclip-format/states';
import { decodeTextureTable, encodeTextureTable } from '@endfield/noclip-format/texture-table';

import { encodeArchive, fromUint8Array, openArchive } from '@mary-ext/czar';

import { pointViewKey } from '../../../viewer/src/scene/point-view-cache.ts';
import { externalTextures } from '../external-textures.ts';
import { checkBoot, writeBoot } from './oem-boot.ts';
import { viewState, writeJson } from './oem-release.ts';
import { webLayout } from './web-layout.ts';
import { writeSharedAssets } from './shared-assets.ts';
import { limitMaterialMips, opaqueMaps, trimUnusedMaps } from './valley-materials.ts';

/* oxlint-disable no-await-in-loop -- bounded memory and sequential staging of immutable scene data */

export const summary = 'pool matching scene assets and flatten optional texture layers into an HTTP release';
/** command usage, available without opening the install */
export const usage = 'usage: oem-web <preview-release> -o <releases>';

const loadScene = async (root: string, catalog: Catalog, scene: string, compactMaterials: boolean, recompress: boolean, web?: Companion[]) => {
	const entry = catalog.packages[scene];
	if (!entry.coreSha256 || !entry.bootSha256 || entry.path !== 'packages/' + scene + '/' ||
		!/^\w+$/.test(scene) || scene === 'shared') {
		throw new Error('expected a pinned preview package: ' + scene);
	}
	const directory = join(root, entry.path);
	const bytes = await readFile(join(directory, CORE_ARCHIVE));
	if (hash('sha256', bytes) !== entry.coreSha256) {
		throw new Error('core changed: ' + scene);
	}
	const archive = await openArchive(fromUint8Array(bytes));
	const members = new Map<string, Uint8Array>();
	for (const file of archive.files) {
		members.set(file.path, await file.bytes());
	}
	const manifest = validateManifest(JSON.parse(zstdDecompressSync(members.get(CORE_PATHS.manifest)!).toString()), web ? WEB_FEATURES : undefined);
	if (manifest.scene.id !== scene || manifest.generation !== entry.generation || entry.version !== manifest.version ||
		manifest.source.buildGuid !== catalog.source.buildGuid || manifest.source.contentHash !== catalog.source.contentHash) {
		throw new Error('package binding mismatch: ' + scene);
	}
	const { info } = await checkBoot(directory, entry.coreSha256, entry.bootSha256);
	const blobs = decodeBlobTable(members.get(CORE_PATHS.blobs)!);
	if (web) {
		if (!manifest.requiredFeatures?.includes(SHARED_ASSETS) || layerKinds.some((kind) => info[kind])) {
			throw new Error('repacking requires a flattened web edition');
		}
	} else {
		manifest.requiredFeatures = [SHARED_ASSETS];
	}
	const hasLayers = layerKinds.some(kind => info[kind]);
	const wuling = recompress && ['map02', 'indie_dg005', 'indie_dg007', 'indie_dg016'].includes(scene);
	const trimLegacy = web && (scene === 'map01' || scene === 'base01_lv001');
	if (hasLayers || compactMaterials || wuling || trimLegacy) {
		const table = decodeTextureTable(zstdDecompressSync(members.get(CORE_PATHS.textures)!));
		for (const kind of layerKinds) {
			const layer = info[kind];
			if (!layer) {
				continue;
			}
			applyColourLayer(layer, manifest.archives.length, table, blobs, kind, manifest.terrain?.splat);
			const { name, dataOffset, size } = layer;
			manifest.archives.push({ role: 'assets', tile: null, name, dataOffset, size });
		}
		if (hasLayers) manifest.requiredFeatures.push(AUTHORED_AVIF);
		if (compactMaterials || wuling || trimLegacy) {
			if (compactMaterials && scene !== 'map01') throw new Error('Compact material edition requires map01');
			const unpack = (key: string) => zstdDecompressSync(members.get(key)!);
			const protectedIds = externalTextures(
				JSON.parse(unpack(CORE_PATHS.environment).toString()),
				members.has(CORE_PATHS.water) ? JSON.parse(unpack(CORE_PATHS.water).toString()) : undefined,
				members.has(CORE_PATHS.cloth) ? unpack(CORE_PATHS.cloth) : undefined,
			);
			const materials = JSON.parse(unpack(CORE_PATHS.materials).toString());
			if (trimLegacy && web) {
				// The earlier releases predate orphan removal. Keep any texture
				// named explicitly in a baked view, even outside the look tables.
				const focus = new Set<number>();
				for (const part of web) for (const point of part.points) {
					if (point.scene === scene) for (const id of point.view?.focus ?? []) focus.add(id);
				}
				for (let id = 0; id < table.count; id++) {
					const entry = table.entry(id);
					if (entry?.status === 'ready' && entry.pieces.some((p) => focus.has(p.blob))) protectedIds.add(id);
				}
				trimUnusedMaps(table, blobs, protectedIds, materials, 128);
			} else if (wuling) trimUnusedMaps(table, blobs, protectedIds, materials);
			else limitMaterialMips(table, blobs, opaqueMaps(materials, protectedIds));
		}
		const entries = Array.from({ length: table.count }, (_, id) => table.entry(id)!);
		members.set(CORE_PATHS.textures, zstdCompressSync(encodeTextureTable(table.samplers, entries)));
	}
	if (web) {
		const first = archive.files[0].position;
		const core = new Map(archive.files.map((file) => [file.position - first, members.get(file.path)!]));
		const layout = await webLayout({ directory, manifest, members, blobs, core }, web);
		return { directory, members, manifest, blobs, cloth: info.clothPages, layout };
	}
	return { directory, members, manifest, blobs, cloth: info.clothPages };
};

type Scene = Awaited<ReturnType<typeof loadScene>>;

const writeScene = async (dir: string, source: Scene) => {
	const { directory, manifest, members, blobs, cloth } = source;
	await mkdir(dir, { recursive: true });
	for (const archive of manifest.archives) {
		if (archive.role === 'core' || archive.role === 'assets' ||
			(archive.role === 'irradiance' && source.layout && blobs.some((b) => manifest.archives[b.archive] === archive))) {
			continue;
		}
		if (!/^(shards|irradiance)\/[\w.-]+\.czar$/.test(archive.name)) {
			throw new Error('invalid source archive path');
		}
		const path = join(directory, archive.name);
		if ((await stat(path)).size !== archive.size) {
			throw new Error('archive size mismatch: ' + archive.name);
		}
		await mkdir(dirname(join(dir, archive.name)), { recursive: true });
		await link(path, join(dir, archive.name));
	}
	if (cloth) {
		await mkdir(join(dir, 'assets'));
		await link(join(directory, cloth.name), join(dir, cloth.name));
	}
	// Core blobs sort before the tables. Their offsets relative to the first
	// member are unaffected by a change in the manifest or table sizes.
	members.set(CORE_PATHS.blobs, encodeBlobTable(blobs));
	const generation = createHash('sha256');
	for (const [path, data] of members) {
		if (path !== CORE_PATHS.manifest) {
			generation.update(data);
		}
	}
	manifest.generation = generation.digest('hex').slice(0, 32);
	members.set(CORE_PATHS.manifest, zstdCompressSync(Buffer.from(JSON.stringify(manifest))));
	const core = encodeArchive(Array.from(members, ([path, data]) => ({ path, data })));
	await writeFile(join(dir, CORE_ARCHIVE), core, { flag: 'wx' });
	await writeFile(join(dir, CORE_BROTLI), brotliCompressSync(core, {
		params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
	}), { flag: 'wx' });
	return {
		generation: manifest.generation,
		coreSha256: hash('sha256', core),
		bootSha256: await writeBoot(dir, core, manifest, cloth),
	};
};

const writeCompanions = async (
	read: (path: string) => Promise<unknown>,
	stage: string,
	catalog: Catalog,
	next: Catalog,
	scenes: Map<string, Scene>,
) => {
	for (const path of Object.values(catalog.files)) {
		const partition = await read(path);
		if (!isCompanion(partition) || partition.release !== catalog.release) {
			throw new Error('invalid companion: ' + path);
		}
		const states = new Map<string, StatesInfo>();
		for (const point of partition.points) {
			const scene = scenes.get(point.scene);
			if (!scene || !point.view) {
				throw new Error('missing preview: ' + point.id);
			}
			const merged = states.getOrInsertComputed(point.scene, () => companionStates(scene.manifest.states, partition));
			const { shown } = viewState(merged, point);
			const old = await pointViewKey(catalog.packages[point.scene].generation, point.level, point.position, shown);
			if (point.view.key !== old) {
				throw new Error('unverified point pose: ' + point.id);
			}
			// Packing changes addresses, never poses, geometry, state or blob ids.
			point.view.key = await pointViewKey(scene.manifest.generation, point.level, point.position, shown);
			const focus = point.view.focus;
			while (focus?.length && !validFocus(focus, scene.blobs)) {
				focus.pop();
			}
		}
		await writeJson(join(stage, path), { ...partition, release: next.release });
	}
	if (catalog.navigation) {
		const nav = await read(catalog.navigation);
		if (!isNavigation(nav) || !matchesNavigation(nav, catalog)) {
			throw new Error('invalid navigation companion');
		}
		const generations = Object.fromEntries([...scenes].map(([name, scene]) => [name, scene.manifest.generation]));
		await writeJson(join(stage, catalog.navigation), { ...nav, generations, release: next.release });
	}
};

/**
 * @param args input preview and destination release root
 * @throws {Error} for an incomplete or mismatched preview or an invalid archive layout
 */
export const run = async (args: string[]): Promise<void> => {
	const { positionals, values } = parseArgs({
		args, allowPositionals: true, options: { output: { type: 'string', short: 'o' } },
	});
	if (positionals.length !== 1 || !values.output) {
		throw new Error(usage);
	}
	const root = resolve(positionals[0]);
	const output = resolve(values.output);
	const read = async (path: string): Promise<unknown> => JSON.parse(await readFile(join(root, path), 'utf8'));
	console.log(JSON.stringify(await packWeb(root, output, await read('index.json'), read)));
};

/** The catalog and its owned companions may be a projection of a larger verified preview. */
export const packWeb = async (
	root: string,
	output: string,
	catalog: unknown,
	read: (path: string) => Promise<unknown>,
	recompress = false,
	compactMaterials = false,
	repack?: { cache?: string },
) => {
	if (!isCatalog(catalog) || catalog.framing?.version !== 7 || !Object.keys(catalog.packages).length) {
		throw new Error('expected a complete v7 preview');
	}
	const partitions: Companion[] = [];
	if (repack) {
		for (const path of Object.values(catalog.files)) {
			const part = await read(path);
			if (!isCompanion(part) || part.release !== catalog.release) throw new Error('invalid partition ' + path);
			partitions.push(part);
		}
	}
	const scenes = new Map<string, Scene>();
	for (const name of Object.keys(catalog.packages)) {
		scenes.set(name, await loadScene(root, catalog, name, compactMaterials, recompress, repack ? partitions : undefined));
	}
	await mkdir(output, { recursive: true });
	const stage = await mkdtemp(join(output, '.web-'));
	try {
		await writeSharedAssets(join(stage, 'packages'), [...scenes.values()], recompress, repack);
		const packages = structuredClone(catalog.packages);
		for (const [name, scene] of scenes) {
			const entry = packages[name];
			if (repack) {
				const features = scene.manifest.requiredFeatures ??= [];
				const codecs = new Set(scene.blobs.map((blob) => blob.codec));
				if (codecs.has(BlobCodec.Bc7Planes) && !features.includes(BC7_PLANES)) features.push(BC7_PLANES);
				if (codecs.has(BlobCodec.ProbePlanes) && !features.includes(PROBE_PLANES)) features.push(PROBE_PLANES);
			}
			Object.assign(entry, await writeScene(join(stage, entry.path), scene));
		}
		const release = hash('sha256', JSON.stringify({ preview: catalog.release, packages })).slice(0, 16);
		const next = { ...catalog, release, packages };
		await writeCompanions(read, stage, catalog, next, scenes);
		await writeJson(join(stage, 'index.json'), next);
		const destination = join(output, release);
		await rename(stage, destination);
		return { release, destination };
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
};
