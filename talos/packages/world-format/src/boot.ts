/**
 * optional OEM transport for a complete v2 package. the catalog pins the decoded boot bytes and the original
 * core independently. package generation, state, blob ids and all game values stay fixed.
 *
 * @module
 */
import { viewOf } from './binary.ts';
import type { BlobRecord } from './blob-table.ts';
import { isClothPages, type ClothPages } from './cloth.ts';
import { isColourLayer, layerKinds, type ColourLayer } from './colour-layer.ts';
import { CONTAINER_ALIGN, decodeContainer, fourcc } from './container.ts';
import { PackageFormatError } from './errors.ts';
import { ARCHIVE_ID_LENGTH, CORE_PATHS, type StreamedArchive } from './manifest.ts';

/** layout descriptor inside the optional transport */
export const BOOT_INFO = 'boot.json';

/** differences of ready blob ids in geometry id order */
export const BOOT_GEOMETRIES = 'tables/geometry-ids.bin';

/** large scene tables stored by byte column for transfer */
export const BOOT_COLUMNS: ReadonlySet<string> = new Set([
	CORE_PATHS.blobs,
	CORE_PATHS.tree,
	CORE_PATHS.textures,
	CORE_PATHS.irradiance,
	CORE_PATHS.reflectionProbes,
]);

/** extra coarse members are a normal, immutable range archive */
export interface BootInfo {
	/** transport layout, independent of the package version */
	version: 1 | 2;
	/** In v2 these shared archives keep byte offsets. Another scene owns the gaps. */
	sparse?: number[];
	/** digest of the corresponding full core */
	coreSha256: string;
	/** appended to the original manifest's archive list at open time */
	layer?: StreamedArchive & { sha256: string };
	/** one nested archive of the particle and LUT tables, at an absolute range in the layer */
	particles?: { offset: number; length: number; sha256: string };
	/** content-named cloth groups for the corresponding simulation table */
	clothPages?: ClothPages;
	colours?: ColourLayer;
	surfaces?: ColourLayer;
	probes?: ColourLayer;
}

const object = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null;
const positive = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const layerPath = new RegExp(`^assets/coarse-[a-f0-9]{${ARCHIVE_ID_LENGTH}}\\.czar$`);

/**
 * @param value decoded boot descriptor
 * @param coreSha256 digest from the same immutable catalog
 * @returns the verified transport layout
 * @throws {PackageFormatError} for an unknown layout, wrong binding, path or range
 */
export const validateBoot = (value: unknown, coreSha256: string): BootInfo => {
	if (!object(value) || (value.version !== 1 && value.version !== 2) || value.coreSha256 !== coreSha256) {
		throw new PackageFormatError('unsupported boot archive or wrong core binding');
	}
	const info: BootInfo = { version: value.version, coreSha256 };
	if (info.version === 2) {
		const sparse = value.sparse;
		if (!Array.isArray(sparse) || !sparse.length || !sparse.every(positive) || new Set(sparse).size !== sparse.length) {
			throw new PackageFormatError('invalid sparse boot archives');
		}
		info.sparse = sparse;
	} else if (value.sparse !== undefined) {
		throw new PackageFormatError('unexpected sparse boot archives');
	}
	for (const kind of layerKinds) {
		const layer = value[kind];
		if (layer === undefined) continue;
		if (!isColourLayer(layer, kind)) throw new PackageFormatError('invalid ' + kind + ' layer');
		info[kind] = layer;
	}
	if (value.clothPages !== undefined) {
		if (!isClothPages(value.clothPages)) {
			throw new PackageFormatError('invalid cloth page layout');
		}
		info.clothPages = value.clothPages;
	}
	const { layer, particles } = value;
	if (layer !== undefined) {
		if (
			!object(layer) ||
			typeof layer.name !== 'string' ||
			!layerPath.test(layer.name) ||
			!positive(layer.size) ||
			!positive(layer.dataOffset) ||
			layer.dataOffset >= layer.size ||
			typeof layer.sha256 !== 'string' ||
			!/^[a-f0-9]{64}$/.test(layer.sha256)
		) {
			throw new PackageFormatError('invalid boot layer');
		}
		info.layer = { name: layer.name, size: layer.size, dataOffset: layer.dataOffset, sha256: layer.sha256 };
	}
	if (particles !== undefined) {
		if (
			!info.layer ||
			!object(particles) ||
			!positive(particles.offset) ||
			!positive(particles.length) ||
			particles.offset < info.layer.dataOffset ||
			particles.offset + particles.length > info.layer.size ||
			typeof particles.sha256 !== 'string' ||
			!/^[a-f0-9]{64}$/.test(particles.sha256)
		) {
			throw new PackageFormatError('invalid particle table range');
		}
		info.particles = { offset: particles.offset, length: particles.length, sha256: particles.sha256 };
	}
	return info;
};

const columnTags = new Set(
	['BLBS', 'NODE', 'REFS', 'GLOB', 'RCHS', 'HLOD', 'SAMP', 'TEXS', 'PCES', 'KEYS', 'GRPS', 'PRBS'].map(
		fourcc,
	),
);

/**
 * transpose fixed records without interpreting the values, preserving NaNs, signed zeros and padding. the
 * ordinary table decoder checks the restored container's magic, version and contents.
 *
 * @param bytes one uncompressed TLV table
 * @param direction whether to group like bytes for transfer or restore row order
 * @returns the transformed table in an independent buffer
 * @throws {PackageFormatError} for invalid sections
 */
export const bootColumns = (bytes: Uint8Array, direction: 'pack' | 'unpack'): Uint8Array => {
	const view = viewOf(bytes);
	const { sections } = decodeContainer(bytes, {
		magic: view.getUint32(0, true),
		majorVersion: view.getUint16(4, true),
		knownTags: columnTags,
		label: 'boot table',
	});
	const result = new Uint8Array(bytes);
	for (const { offset, data, count, stride } of sections.values()) {
		if (!stride || count * stride !== data.byteLength) {
			throw new PackageFormatError('invalid boot table stride');
		}
		if (!count) {
			continue;
		}
		const rows = direction === 'pack' ? count : stride;
		const width = direction === 'pack' ? stride : count;
		for (let j = 0; j < width; j++) {
			for (let i = 0; i < rows; i++) {
				result[offset + j * rows + i] = data[i * width + j];
			}
		}
	}
	return result;
};

/**
 * restores offsets in place from per-archive member ranks. equal ranks name the same bytes, including
 * deduplicated mip pieces. each rank advances by the stored length and the archive's alignment padding.
 *
 * @param blobs owned, decoded boot records in blob id order
 * @param sparse archive indices containing direct offsets instead of dense ranks
 * @throws {PackageFormatError} for a bad rank, conflicting lengths or overflow
 */
export const restoreBootOffsets = (blobs: BlobRecord[], sparse: readonly number[] = []): void => {
	const direct = new Set(sparse);
	for (const [archive, records] of Map.groupBy(blobs, (blob) => blob.archive)) {
		if (direct.delete(archive)) {
			// The usual bounds check against the manifest follows this step.
			let previous: BlobRecord | undefined;
			for (const row of records.toSorted((a, b) => a.offset - b.offset)) {
				if (!row.length || row.offset % CONTAINER_ALIGN || row.offset + row.length > 0x1_0000_0000 ||
					(previous && (row.offset === previous.offset ? row.length !== previous.length :
						row.offset < previous.offset + previous.length))) {
					throw new PackageFormatError('invalid sparse boot member');
				}
				previous = row;
			}
			continue;
		}
		const offsets = new Uint32Array(records.length);
		let next = 0;
		let count = 0;
		for (const blob of records) {
			const delta = (blob.offset >>> 1) ^ -(blob.offset & 1);
			const rank = next + delta;
			if (
				rank < 0 ||
				rank >= records.length ||
				!blob.length ||
				(offsets[rank] !== 0 && offsets[rank] !== blob.length)
			) {
				throw new PackageFormatError('invalid boot member rank or length');
			}
			blob.offset = rank;
			offsets[rank] = blob.length;
			next = rank + 1;
			count = Math.max(count, next);
		}
		let offset = 0;
		for (let rank = 0; rank < count; rank++) {
			const length = offsets[rank];
			if (!length || offset + length > 0x1_0000_0000) {
				throw new PackageFormatError('missing boot member or oversized archive');
			}
			offsets[rank] = offset;
			offset += Math.ceil(length / CONTAINER_ALIGN) * CONTAINER_ALIGN;
		}
		for (const blob of records) {
			blob.offset = offsets[blob.offset];
		}
	}
	if (direct.size) throw new PackageFormatError('unbound sparse boot archive');
};
