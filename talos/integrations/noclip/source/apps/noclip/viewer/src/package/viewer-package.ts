import { type AssembliesTable, decodeAssembliesTable } from '@endfield/noclip-format/assemblies';
import { decodeBlobTable, type BlobRecord } from '@endfield/noclip-format/blob-table';
import { BlobCodec } from '@endfield/noclip-format/blobs';
import { applyColourLayer, layerKinds } from '@endfield/noclip-format/colour-layer';
import {
	BOOT_COLUMNS,
	BOOT_GEOMETRIES,
	BOOT_INFO,
	bootColumns,
	restoreBootOffsets,
	validateBoot,
} from '@endfield/noclip-format/boot';
import {
	type ClothDataBlob,
	type ClothTable,
	decodeClothDataBlob,
	decodeClothTable,
} from '@endfield/noclip-format/cloth';
import {
	type ResolvedEnvironmentTable,
	type EnvironmentTable,
	resolveEnvironment,
} from '@endfield/noclip-format/environment';
import {
	decodeGeometryIndex,
	decodeGeometryTable,
	type GeometryIndex,
} from '@endfield/noclip-format/geometry-table';
import { decodeChains, type Chain } from '@endfield/noclip-format/instances';
import { decodeIrradianceTable, type IrradianceTable } from '@endfield/noclip-format/irradiance';
import { decodeLightsTable, type LightsTable } from '@endfield/noclip-format/lights';
import { decodeLutsTable } from '@endfield/noclip-format/luts';
import {
	AUTHORED_AVIF,
	BOOT_ARCHIVE,
	CORE_ARCHIVE,
	CORE_ARCHIVE_INDEX,
	CORE_PATHS,
	type PackageManifest,
	validateManifest,
	WEB_FEATURES,
} from '@endfield/noclip-format/manifest';
import type { MaterialTable } from '@endfield/noclip-format/materials';
import { resolveParticleLuts, type ParticlesTable } from '@endfield/noclip-format/particles';
import {
	decodeReflectionProbesTable,
	type ReflectionProbesTable,
} from '@endfield/noclip-format/reflection-probes';
import { decodeTextureTable, type TextureTable } from '@endfield/noclip-format/texture-table';
import { decodeTree, type Tree } from '@endfield/noclip-format/tree';
import type { WaterTable } from '@endfield/noclip-format/water';

import { fromUint8Array, openArchive } from '@mary-ext/czar';

import { readCachedRange, type PackageSource } from './package-source.ts';
import { decompressZstd, zstdReady } from './zstd.ts';

/** a blob's absolute byte range in its shard archive */
export interface BlobRange {
	archive: number;
	path: string;
	start: number;
	length: number;
	/** the archive's size, which a read checks to notice a re-packed package */
	archiveSize: number;
}

/** everything the viewer reads from the core archive up front */
export interface ViewerPackage {
	source: PackageSource;
	manifest: PackageManifest;
	tree: Tree;
	blobs: BlobRecord[];
	chains: Chain[];
	geometries: GeometryIndex;
	/** index of the optional range archive holding the rest of the coarse layer */
	coarseArchive?: number;
	materials: MaterialTable;
	textures: TextureTable;
	/** the scene's water */
	water: WaterTable;
	/** the scene's local lights */
	lights: LightsTable;
	/** the scene's local reflection probes */
	reflectionProbes: ReflectionProbesTable;
	/** the particle systems chain draws emit; empty until any deferred table has loaded */
	particles: ParticlesTable;
	/**
	 * @param signal aborts the read on scene unload
	 * @returns all systems and their resolved LUTs when the boot archive deferred them
	 */
	readParticles?: (signal: AbortSignal) => Promise<ParticlesTable>;
	/** the environment volumes and their phases, the phases' sections looked up */
	environment: ResolvedEnvironmentTable;
	/** the baked irradiance volume's cells (empty without one) */
	irradiance: IrradianceTable;
	/** GPU cloth simulation table, or `null` when the package has no simulated cloth */
	cloth: ClothTable | null;
	/** moving/stateful prefab assemblies table, or `null` when absent */
	assemblies: AssembliesTable | null;
	/** reads and decodes the scene's `.clth` simulation blob, or `null` when absent */
	readClothData(signal?: AbortSignal): Promise<ClothDataBlob | null>;
	/**
	 * @param index index of a blob in the core archive
	 * @returns the blob's stored bytes (codec not undone), in a buffer of their own
	 */
	readCoreBlob(index: number): Promise<ArrayBuffer>;
	/**
	 * @param index index of a blob outside the core archive
	 * @returns the archive path and absolute byte range of the blob, for request coalescing
	 * @throws {PackageError} for a core blob
	 */
	blobRange(index: number): BlobRange;
}

/** thrown for a package this viewer can't read */
export class PackageError extends Error {
	override name = 'PackageError';
}

const tables = (archive: Awaited<ReturnType<typeof openArchive>>, name: string) => {
	const optionalMember = async (path: string): Promise<Uint8Array | null> => {
		const columns = name === BOOT_ARCHIVE && BOOT_COLUMNS.has(path);
		const file = archive.get(columns ? path + '.columns' : path);
		if (!file) {
			return null;
		}
		const bytes = await file.bytes();
		if (columns) {
			return bootColumns(bytes, 'unpack');
		}
		return path.endsWith('.zst') ? decompressZstd(bytes) : bytes;
	};
	const member = async (path: string): Promise<Uint8Array> => {
		const bytes = await optionalMember(path);
		if (!bytes) {
			throw new PackageError(`${name} has no ${path}`);
		}
		return bytes;
	};
	const json = async (path: string): Promise<unknown> =>
		JSON.parse(new TextDecoder().decode(await member(path)));
	const particles = async (): Promise<ParticlesTable> => {
		const [data, luts] = await Promise.all([
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
			json(CORE_PATHS.particles) as Promise<ParticlesTable>,
			optionalMember(CORE_PATHS.luts),
		]);
		return luts ? resolveParticleLuts(data, decodeLutsTable(luts)) : data;
	};
	return { member, optionalMember, json, particles };
};

// Metadata can finish while WebGPU is still being initialized. The opened
// package contains mutable residency state, so only one load may claim it.
const prepared = new WeakMap<PackageSource, Promise<ViewerPackage>>();

export function prepareViewerPackage(source: PackageSource): void {
	if (!source.boot || prepared.has(source)) return;
	const job = readPackage(source, () => {});
	prepared.set(source, job);
	void job.catch(() => {
		if (prepared.get(source) === job) prepared.delete(source);
	});
}

/**
 * reads and validates the core archive and decodes its tables.
 *
 * @param source where the package lives
 * @param onProgress reports phases for the UI
 * @returns the opened package
 * @throws {PackageError} on a wrong format or version
 */
export const openViewerPackage = async (
	source: PackageSource,
	onProgress: (phase: string) => void,
): Promise<ViewerPackage> => {
	const job = prepared.get(source);
	if (!job) return readPackage(source, onProgress);
	prepared.delete(source);
	onProgress('decoding tables');
	return job;
};

const readPackage = async (
	source: PackageSource,
	onProgress: (phase: string) => void,
): Promise<ViewerPackage> => {
	if (source.boot) {
		try {
			return await openPackage(source, onProgress, source.boot);
		} catch (error) {
			if (error instanceof Error && error.name === 'AbortError') {
				throw error;
			}
			// boot is an optional transport. an older reader may not understand its layout.
			console.warn('boot archive unavailable, opening full package', error);
		}
	}
	return openPackage(source, onProgress, undefined);
};

// WebViews may expose ImageBitmap without an AV1 image decoder. Probe a
// 1x1 4:4:4 AVIF before replacing any of the native texture records.
let avifSupport: Promise<boolean> | undefined;
async function canDecodeAvif() {
	if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') return false;
	try {
		const data = Uint8Array.from(atob(
			'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAIQAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAAQAAAAEAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAKW1kYXQSAAoHOAAGkBDQaTIUFMJjJIEEEE8oAAAASFrZXNYwF0A='
		), c => c.charCodeAt(0));
		const bitmap = await createImageBitmap(new Blob([data], { type: 'image/avif' }), { colorSpaceConversion: 'none' });
		bitmap.close();
		return !!new OffscreenCanvas(1, 1).getContext('2d');
	} catch {
		return false;
	}
}

const openPackage = async (
	source: PackageSource,
	onProgress: (phase: string) => void,
	binding: PackageSource['boot'],
): Promise<ViewerPackage> => {
	const name = binding ? BOOT_ARCHIVE : CORE_ARCHIVE;
	onProgress(`reading ${name}`);
	const core = await source.readFile(name);
	const archive = await openArchive(fromUint8Array(core));
	// the first member sits at the start of the data section, which core blob offsets are relative to
	const coreData = archive.files[0]?.position ?? 0;

	onProgress('decoding tables');
	await zstdReady;
	const { member, optionalMember, json, particles: loadParticles } = tables(archive, name);
	const boot = binding && validateBoot(await json(BOOT_INFO), binding.coreSha256);

	let manifest: PackageManifest;
	try {
		manifest = validateManifest(await json(CORE_PATHS.manifest), WEB_FEATURES);
	} catch (error) {
		throw new PackageError(error instanceof Error ? error.message : String(error));
	}
	if (binding && manifest.generation !== binding.generation) {
		throw new PackageError('boot archive generation mismatch');
	}
	if (manifest.requiredFeatures?.includes(AUTHORED_AVIF) && !(await (avifSupport ??= canDecodeAvif()))) {
		throw new PackageError('this web package requires AVIF image decoding');
	}
	const layer = boot?.layer;
	const deferred = boot?.particles;
	const coarseArchive = layer ? manifest.archives.length : undefined;
	if (layer) {
		manifest.archives.push({
			role: 'assets',
			tile: null,
			name: layer.name,
			size: layer.size,
			dataOffset: layer.dataOffset,
		});
	}
	const [
		tree,
		blobs,
		chains,
		geometries,
		materials,
		textures,
		water,
		lights,
		reflectionProbes,
		initialParticles,
		environment,
		irradiance,
		cloth,
		assemblies,
	] = await Promise.all([
		member(CORE_PATHS.tree).then(decodeTree),
		member(CORE_PATHS.blobs).then(decodeBlobTable),
		member(CORE_PATHS.chains).then(decodeChains),
		boot
			? member(BOOT_GEOMETRIES).then(decodeGeometryIndex)
			: member(CORE_PATHS.geometries).then(decodeGeometryTable),
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
		json(CORE_PATHS.materials) as Promise<MaterialTable>,
		member(CORE_PATHS.textures).then(decodeTextureTable),
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
		json(CORE_PATHS.water) as Promise<WaterTable>,
		member(CORE_PATHS.lights).then(decodeLightsTable),
		optionalMember(CORE_PATHS.reflectionProbes).then((bytes): ReflectionProbesTable =>
			bytes === null ? { probes: [] } : decodeReflectionProbesTable(bytes),
		),
		deferred ? null : loadParticles(),
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same package version as the manifest
		(json(CORE_PATHS.environment) as Promise<EnvironmentTable>).then(resolveEnvironment),
		member(CORE_PATHS.irradiance).then(decodeIrradianceTable),
		optionalMember(CORE_PATHS.cloth).then((bytes): ClothTable | null =>
			bytes === null ? null : decodeClothTable(bytes),
		),
		optionalMember(CORE_PATHS.assemblies).then((bytes): AssembliesTable | null =>
			bytes === null ? null : decodeAssembliesTable(bytes),
		),
	]);
	if (boot) {
		if (boot.clothPages) {
			if (!cloth || cloth.cloths.length !== boot.clothPages.clothCount) {
				throw new PackageError('cloth page count disagrees with the package');
			}
			cloth.pages = boot.clothPages;
		}
		restoreBootOffsets(blobs, boot.sparse);
		if (layerKinds.some(kind => boot[kind]) && await (avifSupport ??= canDecodeAvif())) {
			for (const kind of layerKinds) {
				const layer = boot[kind];
				if (!layer) continue;
				const { name, size, dataOffset } = layer;
				applyColourLayer(layer, manifest.archives.length, textures, blobs, kind, manifest.terrain?.splat);
				manifest.archives.push({ role: 'assets', tile: null, name, size, dataOffset });
			}
		}
		for (const blob of blobs) {
			const file = manifest.archives[blob.archive];
			if (
				!file ||
				blob.offset + blob.length >
					(file.role === 'core' ? core.length - coreData : file.size - file.dataOffset)
			) {
				throw new PackageError('invalid boot blob range');
			}
		}
	}
	let particles: ParticlesTable = initialParticles ?? { systems: [] };
	const readParticles =
		layer && deferred
			? async (signal: AbortSignal) => {
					const bytes = await readCachedRange(
						source,
						layer.name,
						{
							...deferred,
							fileSize: layer.size,
							content: [{ kind: 'particles', bytes: deferred.length }],
						},
						signal,
					);
					const data = await tables(await openArchive(fromUint8Array(bytes)), layer.name).particles();
					signal.throwIfAborted();
					particles = data;
					return data;
				}
			: undefined;

	const readCoreBlob = (index: number): Promise<ArrayBuffer> => {
		const blob = blobs[index];
		const start = coreData + blob.offset;
		if (blob.archive !== CORE_ARCHIVE_INDEX || start + blob.length > core.length) {
			return Promise.reject(new PackageError(`blob ${index} isn't in ${name}`));
		}
		// copied out of the archive buffer, so it can be transferred to a worker
		return Promise.resolve(core.slice(start, start + blob.length).buffer);
	};

	const blobRange = (index: number): BlobRange => {
		const blob = blobs[index];
		const info = manifest.archives[blob.archive];
		if (info.role === 'core') {
			throw new PackageError(`blob ${index} is in ${name}, which is read whole`);
		}
		return {
			archive: blob.archive,
			path: info.name,
			start: info.dataOffset + blob.offset,
			length: blob.length,
			archiveSize: info.size,
		};
	};

	return {
		source,
		manifest,
		tree,
		blobs,
		coarseArchive,
		chains,
		geometries,
		materials,
		textures,
		water,
		lights,
		reflectionProbes,
		get particles() {
			return particles;
		},
		readParticles,
		environment,
		irradiance,
		cloth,
		assemblies,
		async readClothData(signal) {
			if (cloth === null || cloth.blob === null) {
				return null;
			}
			const record = blobs[cloth.blob];
			let stored: Uint8Array;
			if (record.archive === CORE_ARCHIVE_INDEX) {
				stored = new Uint8Array(await readCoreBlob(cloth.blob));
			} else {
				const range = blobRange(cloth.blob);
				stored = await readCachedRange(
					source,
					range.path,
					{
						offset: range.start,
						length: range.length,
						fileSize: range.archiveSize,
						content: [{ kind: 'cloth', bytes: range.length }],
					},
					signal,
				);
			}
			const raw = record.codec === BlobCodec.Zstd ? decompressZstd(stored, record.rawLength) : stored;
			return decodeClothDataBlob(raw);
		},
		readCoreBlob,
		blobRange,
	};
};
