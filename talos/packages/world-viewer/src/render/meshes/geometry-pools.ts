/**
 * shared vertex and index buffers that still geometries are sub-allocated from, so draws of different
 * geometries bind the same buffers and pick their data through `baseVertex` and `firstIndex`
 *
 * @module
 */

import { type RangeAllocation, RangeAllocator } from '../../gfx/range-allocator.ts';
import { flushUploadBatch, writeBufferStaged } from '../../gfx/staged-write.ts';
import type { DecodedGeometry } from '../../package/decode-protocol.ts';
import type { GeometryIndices, GeometryPlacement, GeometryVertices } from '../core/resident.ts';

import { POSITION_FORMATS, type PositionFormat, UV_FORMATS, type UvFormat } from './pipeline-variants.ts';

/** a geometry's vertex streams, in the order the widest mesh layout binds them */
export const STREAMS = ['position', 'normal', 'uv0', 'uv1', 'tangent', 'color'] as const;
export type Stream = (typeof STREAMS)[number];

/** bytes per vertex of each stream: positions and UV sets take their format's */
const strideOf = (stream: Stream, positionFormat: PositionFormat, uvFormat: UvFormat): number => {
	switch (stream) {
		case 'position': {
			return positionFormat === 'unorm16x4' ? 8 : 16;
		}
		case 'uv0':
		case 'uv1': {
			return uvFormat === 'unorm16x2' ? 4 : 8;
		}
		case 'normal':
		case 'tangent':
		case 'color': {
			return 4;
		}
	}
};

/**
 * vertices a vertex pool starts with: few geometries have float UVs or colours, so most pools stay small,
 * while the compact 16-bit one grows to a few million
 */
const INITIAL_VERTICES = 1 << 16;
/** 4-byte index units an index pool starts with (512k 16-bit or 256k 32-bit indices) */
const INITIAL_INDEX_UNITS = 1 << 18;
/** how much a full pool grows by, which bounds its unused tail */
const GROWTH = 1.5;
/** shrink a grown pool when its high-water mark drops to or below this fraction of capacity */
const SHRINK_THRESHOLD = 0.4;

// WebGL has to initialise a replacement buffer and copy the entire old pool
// before drawing again. Keep existing pages immutable in size while streaming.
interface Page {
	units: number;
	release(): void;
}

/** buffers sub-allocated together by one range allocator, each with its own bytes per unit */
class PoolBuffers {
	buffers: GPUBuffer[];
	readonly #device: GPUDevice;
	readonly #label: string;
	readonly #usage: GPUBufferUsageFlags;
	readonly #unitBytes: readonly number[];
	readonly #initialUnits: number;
	readonly #maxUnits: number;
	readonly #allocator: RangeAllocator;
	readonly #page?: Page;

	constructor(
		device: GPUDevice,
		options: {
			label: string;
			usage: GPUBufferUsageFlags;
			unitBytes: readonly number[];
			initialUnits: number;
			page?: Page;
		},
	) {
		this.#device = device;
		this.#label = options.label;
		this.#usage = options.usage | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
		this.#unitBytes = options.unitBytes;
		this.#page = options.page;
		const limit = Math.floor(device.limits.maxBufferSize / Math.max(...options.unitBytes));
		this.#maxUnits = Math.min(this.#page?.units ?? limit, limit);
		const units = Math.min(this.#page?.units ?? options.initialUnits, this.#maxUnits);
		this.#initialUnits = units;
		this.#allocator = new RangeAllocator(units);
		this.buffers = this.#create(units);
	}

	get bytes(): number {
		let bytes = 0;
		for (const buffer of this.buffers) {
			bytes += buffer.size;
		}
		return bytes;
	}

	/** @returns `count` units, growing the buffers when no free range fits, or `null` past the device's limit */
	allocate(count: number): RangeAllocation | null {
		const allocation = this.#allocator.allocate(count);
		if (allocation !== null) {
			return allocation;
		}
		const capacity = this.#allocator.capacity;
		if (capacity >= this.#maxUnits) {
			return null;
		}
		// room for the request even if all free space is fragmented
		this.#grow(Math.min(this.#maxUnits, Math.max(Math.ceil(capacity * GROWTH), capacity + count)));
		return this.#allocator.allocate(count);
	}

	/** @returns whether the buffers were shrunk (so callers must repoint bindings) */
	free(allocation: RangeAllocation): boolean {
		this.#allocator.free(allocation);
		if (this.#page && !this.#allocator.used) {
			this.#page.release();
			this.destroy();
			return false;
		}
		return this.#maybeShrink();
	}

	destroy(): void {
		for (const buffer of this.buffers) {
			buffer.destroy();
		}
	}

	#create(units: number): GPUBuffer[] {
		return this.#unitBytes.map((unitBytes, i) =>
			this.#device.createBuffer({
				label: `${this.#label} ${i}`,
				size: Math.max(4, units * unitBytes),
				usage: this.#usage,
			}),
		);
	}

	/**
	 * shrinks the buffers when a grown pool's live high-water mark falls well below capacity, returning unused
	 * tail VRAM to the device. called on free (during eviction, before a frame encodes)
	 */
	#maybeShrink(): boolean {
		const capacity = this.#allocator.capacity;
		if (capacity <= this.#initialUnits) {
			return false;
		}
		const highWater = this.#allocator.highWater;
		if (highWater > capacity * SHRINK_THRESHOLD) {
			return false;
		}
		const units = Math.max(this.#initialUnits, Math.ceil(highWater * GROWTH));
		if (units >= capacity) {
			return false;
		}
		flushUploadBatch({ keepOpen: true });
		const previous = this.buffers;
		const next = this.#create(units);
		if (highWater > 0) {
			const encoder = this.#device.createCommandEncoder({ label: `${this.#label} shrink` });
			previous.forEach((buffer, i) => {
				const copyBytes = highWater * this.#unitBytes[i];
				if (copyBytes > 0) {
					encoder.copyBufferToBuffer(buffer, 0, next[i], 0, copyBytes);
				}
			});
			this.#device.queue.submit([encoder.finish()]);
		}
		for (const buffer of previous) {
			buffer.destroy();
		}
		this.buffers = next;
		this.#allocator.shrink(units);
		return true;
	}

	/**
	 * copies the buffers into larger ones. bindings recorded before stay valid only until submitted, so pools
	 * grow while uploading, before a frame encodes
	 */
	#grow(units: number): void {
		// flush any batched staged writes into the old buffers before copying them to the new ones
		flushUploadBatch({ keepOpen: true });
		const previous = this.buffers;
		const next = this.#create(units);
		// queue order keeps writes made to the old buffers ahead of the copy
		const encoder = this.#device.createCommandEncoder({ label: `${this.#label} growth` });
		previous.forEach((buffer, i) => encoder.copyBufferToBuffer(buffer, 0, next[i], 0, buffer.size));
		this.#device.queue.submit([encoder.finish()]);
		for (const buffer of previous) {
			buffer.destroy();
		}
		this.buffers = next;
		this.#allocator.grow(units);
	}
}

/**
 * the vertex streams of geometries with one UV format and stream set, sub-allocated by vertex: a geometry's
 * range is at the same vertices of every stream's buffer, since `baseVertex` applies to all of them
 */
class VertexPool {
	readonly vertices: GeometryVertices;
	/** the streams with a buffer of their own */
	readonly stored: readonly Stream[];
	/** bytes per vertex over {@link stored} */
	readonly stride: number;
	readonly #buffers: PoolBuffers;
	/** per {@link STREAMS} entry, the index of the stored stream it's bound from */
	readonly #source: readonly number[];

	constructor(
		device: GPUDevice,
		{
			positionFormat,
			uvFormat,
			compact,
			order,
		}: { positionFormat: PositionFormat; uvFormat: UvFormat; compact: boolean; order: number },
		page?: Page,
	) {
		// a compact geometry has neither UV set 1 nor colours: its set 1 binds set 0, which the game reads in its
		// place, and its colours bind its normals, which the shaders ignore without `HasColors`
		const stored = STREAMS.filter((stream) => !compact || (stream !== 'uv1' && stream !== 'color'));
		const sourceOf: Partial<Record<Stream, Stream>> = compact ? { uv1: 'uv0', color: 'normal' } : {};
		this.stored = stored;
		this.#source = STREAMS.map((stream) => stored.indexOf(sourceOf[stream] ?? stream));
		const unitBytes = stored.map((stream) => strideOf(stream, positionFormat, uvFormat));
		this.stride = unitBytes.reduce((sum, bytes) => sum + bytes, 0);
		this.#buffers = new PoolBuffers(device, {
			label: `geometry pool ${positionFormat} ${uvFormat}${compact ? ' compact' : ''}`,
			usage: GPUBufferUsage.VERTEX,
			unitBytes,
			initialUnits: INITIAL_VERTICES,
			page,
		});
		this.vertices = {
			streams: STREAMS.map(() => ({ buffer: null, offset: 0, size: undefined })),
			order,
		};
		this.#point();
	}

	get bytes(): number {
		return this.#buffers.bytes;
	}

	/** @returns `count` vertices of every stored stream, or `null` past the device's limit */
	allocate(count: number): RangeAllocation | null {
		const before = this.#buffers.buffers;
		const allocation = this.#buffers.allocate(count);
		if (before !== this.#buffers.buffers) this.#point();
		return allocation;
	}

	/** @returns a stored stream's buffer, for writing a geometry's range */
	buffer(stream: Stream): GPUBuffer {
		return this.#buffers.buffers[this.stored.indexOf(stream)];
	}

	free(allocation: RangeAllocation): void {
		if (this.#buffers.free(allocation)) {
			this.#point();
		}
	}

	destroy(): void {
		this.#buffers.destroy();
	}

	/** points the bindings at the current buffers, which growth replaces */
	#point(): void {
		const buffers = this.#buffers.buffers;
		this.vertices.streams.forEach((binding, i) => {
			binding.buffer = buffers[this.#source[i]];
		});
	}
}

/** indices of one format, sub-allocated in 4-byte units */
class IndexPool {
	readonly indices: GeometryIndices;
	readonly #buffers: PoolBuffers;

	constructor(device: GPUDevice, format: GPUIndexFormat, page?: Page) {
		this.#buffers = new PoolBuffers(device, {
			label: `geometry pool ${format} indices`,
			usage: GPUBufferUsage.INDEX,
			unitBytes: [4],
			initialUnits: INITIAL_INDEX_UNITS,
			page,
		});
		this.indices = { buffer: this.#buffers.buffers[0], format };
	}

	get bytes(): number {
		return this.#buffers.bytes;
	}

	/** @returns `count` units, or `null` past the device's limit */
	allocate(count: number): RangeAllocation | null {
		const allocation = this.#buffers.allocate(count);
		this.indices.buffer = this.#buffers.buffers[0];
		return allocation;
	}

	free(allocation: RangeAllocation): void {
		if (this.#buffers.free(allocation)) {
			this.indices.buffer = this.#buffers.buffers[0];
		}
	}

	destroy(): void {
		this.#buffers.destroy();
	}
}

/** where {@link GeometryPools.place} put a geometry */
export interface PlacedGeometry {
	vertices: GeometryVertices;
	indices: GeometryIndices;
	/** its first vertex and index in the bound buffers, added to its submeshes' */
	baseVertex: number;
	firstIndex: number;
	/** bytes of its ranges */
	bytes: number;
	placement: GeometryPlacement;
}

/** what {@link GeometryPools.place} uploads: a decoded geometry's streams and indices */
export interface PoolableGeometry {
	vertexCount: number;
	positionFormat: PositionFormat;
	uvFormat: UvFormat;
	streams: Record<Stream, ArrayBuffer | null>;
	/** a multiple of 4 bytes */
	indices: ArrayBuffer;
	indexFormat: GPUIndexFormat;
	submeshes: DecodedGeometry['submeshes'];
}

// WebGL2 has no baseVertex. Add the pool and submesh offsets once on
// upload so adjacent draws can share their vertex attribute pointers.
// Always widen before addition. 0xffff is a valid authored vertex, but
// WebGL2 would treat it as primitive restart in a 16-bit element buffer.
const rebase = (geometry: PoolableGeometry, start: number): Uint32Array<ArrayBuffer> => {
	const source = geometry.indexFormat === 'uint16' ? new Uint16Array(geometry.indices) : new Uint32Array(geometry.indices);
	const result = new Uint32Array(source.length);
	for (const { firstIndex, indexCount, baseVertex } of geometry.submeshes) {
		const base = start + baseVertex;
		const end = firstIndex + indexCount;
		for (let i = firstIndex; i < end; i++) {
			result[i] = source[i] + base;
		}
	}
	return result;
};

// Native draws can share a single growable pool per layout. For rebased
// WebGL indices keep offsets local to a page and reuse holes before adding one.
const reserve = <T extends VertexPool | IndexPool>(
	pools: Set<T>, count: number, pageUnits: number, create: (page?: Page) => T,
): { pool: T; range: RangeAllocation } | null => {
	for (const pool of pools) {
		const range = pool.allocate(count);
		if (range) return { pool, range };
	}
	if (!pageUnits && pools.size) return null;
	// Rare formats stay small. Common layouts reach a bounded page size
	// after two allocations. One large mesh can take its own larger page.
	const pool: T = create(pageUnits ? {
		units: Math.max(count, pageUnits * (1 << Math.min(2, pools.size))),
		release: () => pools.delete(pool),
	} : undefined);
	const range = pool.allocate(count);
	if (!range) {
		pool.destroy();
		return null;
	}
	pools.add(pool);
	return { pool, range };
};

/** Vertex pools per position format, UV format and stream set, and index pools per index format. */
export class GeometryPools {
	readonly #device: GPUDevice;
	/** whether the backend requires pool-relative indices instead of a per-draw base vertex */
	readonly absoluteIndices: boolean;
	/** by position format, UV format, then compact and full; created on first use */
	readonly #vertexPools = Array.from(
		{ length: POSITION_FORMATS.length * UV_FORMATS.length * 2 },
		() => new Set<VertexPool>(),
	);
	readonly #indexPools = new Map<GPUIndexFormat, Set<IndexPool>>();
	/** zeros written over streams a geometry lacks, grown as needed */
	#zeros = new Uint8Array(0);

	/**
	 * @param device the device
	 * @param options how the backend addresses pooled vertices
	 */
	constructor(device: GPUDevice, { absoluteIndices }: { absoluteIndices: boolean }) {
		this.#device = device;
		this.absoluteIndices = absoluteIndices;
	}

	/** @returns bytes of every pool's buffers */
	get bytes(): number {
		let bytes = 0;
		for (const pools of [...this.#vertexPools, ...this.#indexPools.values()]) {
			for (const pool of pools) bytes += pool.bytes;
		}
		return bytes;
	}

	/**
	 * uploads a geometry's streams and indices into ranges of the pools. a stream the geometry lacks but its
	 * pool stores is written as the zeros an unpooled geometry binds for it, and UV set 1 as set 0
	 *
	 * @param geometry the decoded streams and indices
	 * @returns where it went, or `null` when a pool would outgrow the device's largest buffer
	 */
	place(geometry: PoolableGeometry): PlacedGeometry | null {
		const { streams } = geometry;
		const compact = streams.uv1 === null && streams.color === null;
		const p =
			(POSITION_FORMATS.indexOf(geometry.positionFormat) * UV_FORMATS.length +
				UV_FORMATS.indexOf(geometry.uvFormat)) *
				2 +
			(compact ? 0 : 1);
		const vertexCount = Math.max(1, geometry.vertexCount);
		const placed = reserve(
			this.#vertexPools[p], vertexCount, this.absoluteIndices ? INITIAL_VERTICES * 2 : 0,
			(page) => new VertexPool(this.#device, {
				positionFormat: geometry.positionFormat,
				uvFormat: geometry.uvFormat,
				compact,
				order: compact ? 0 : 1,
			}, page),
		);
		if (!placed) return null;
		const { pool, range: vertices } = placed;
		const format = this.absoluteIndices ? 'uint32' : geometry.indexFormat;
		const data = this.absoluteIndices ? rebase(geometry, vertices.start) : geometry.indices;
		const indexUnits = Math.max(1, data.byteLength / 4);
		const indexed = reserve(
			this.#indexPools.getOrInsertComputed(format, () => new Set<IndexPool>()),
			indexUnits, this.absoluteIndices ? INITIAL_INDEX_UNITS * 2 : 0,
			(page) => new IndexPool(this.#device, format, page),
		);
		if (!indexed) {
			pool.free(vertices);
			return null;
		}
		const { pool: indexPool, range: indices } = indexed;
		const device = this.#device;
		for (const stream of pool.stored) {
			const buffer = pool.buffer(stream);
			const bytes = strideOf(stream, geometry.positionFormat, geometry.uvFormat);
			const offset = vertices.start * bytes;
			const data = streams[stream] ?? (stream === 'uv1' ? streams.uv0 : null);
			writeBufferStaged(device, buffer, offset, data ?? this.#zeroes(geometry.vertexCount * bytes));
		}
		writeBufferStaged(device, indexPool.indices.buffer, indices.start * 4, data);
		return {
			vertices: pool.vertices,
			indices: indexPool.indices,
			baseVertex: vertices.start,
			firstIndex: format === 'uint16' ? indices.start * 2 : indices.start,
			bytes: vertexCount * pool.stride + indexUnits * 4,
			placement: { pool, vertices, indexPool, indices },
		};
	}

	/** @param placement a live placement from {@link place}; its ranges are reused by later geometries */
	free(placement: GeometryPlacement): void {
		placement.pool.free(placement.vertices);
		placement.indexPool.free(placement.indices);
	}

	/** destroys every pool; placements and bindings become unusable */
	destroy(): void {
		for (const pools of [...this.#vertexPools, ...this.#indexPools.values()]) {
			for (const pool of pools) pool.destroy();
		}
	}

	/** @returns `bytes` zeros, a view of a buffer shared across calls */
	#zeroes(bytes: number): Uint8Array<ArrayBuffer> {
		if (this.#zeros.byteLength < bytes) {
			this.#zeros = new Uint8Array(bytes);
		}
		return this.#zeros.subarray(0, bytes);
	}
}
