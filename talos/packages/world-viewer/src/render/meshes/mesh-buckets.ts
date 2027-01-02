import type { GeometryIndex } from '@atlos/world-format/geometry-table';
import { type Chain, ChainDrawFlags, DrawRole } from '@atlos/world-format/instances';

import { alphaTextureOf, LookFlags, type MaterialLook } from '../../looks/look.ts';
import { type LazyMaterialLooks, unsupportedLook } from '../../looks/material-looks.ts';
import { SHADOW_LAYERS } from '../../scene/shadow-volumes.ts';
import type { Resident } from '../core/resident.ts';

import { SORTED_RANGES } from './draw-ranges.ts';
import { type GpuRows, SlotFlags } from './gpu-cull-work.ts';
import { sortBand } from './sorted-runs.ts';

/** minimal geometry stream item contract consumed by mesh buckets and the mesh renderer */
export interface GeometryStreamItem {
	readonly blob: number;
	readonly resident: Resident | null;
}

/** minimal geometry residency lookup consumed by {@link MeshBuckets} */
export interface GeometryStream {
	get(blob: number): GeometryStreamItem | undefined;
}

/**
 * instances sharing one geometry submesh, material and handedness. selection output: only the selector writes
 * it, and renderers keep where its rows landed and its draw order to themselves
 */
export interface MeshBucket {
	geometry: GeometryStreamItem;
	submesh: number;
	material: number;
	look: MaterialLook;
	/** whether the instances' transforms mirror them (negative determinant) */
	mirrored: boolean;
	/** whether the instances are outside the view and only draw into the shadow map */
	castOnly: boolean;
	/** precomputed face-cull index (0 = none, 1 = back, 2 = front), already swapped for {@link mirrored} */
	cullIndex: number;
	/** precomputed `(castOnly ? 0 : 2) + (look.castsShadows ? 0 : 1)` for draw-order sorting */
	shadowRank: number;
	/**
	 * global row indices, grouped by the first shadow layer each instance can cast into (the last group for
	 * none), so each layer draws a prefix of the bucket. GPU buckets reserve their room in `gpu` instead.
	 */
	rows: number[][];
	/**
	 * for a bucket the transparent pass draws ({@link ChainSlot.sorted}), the distance from the camera to each
	 * row's instance, m, parallel to its rows (all in the last group), far to near within a band once
	 * {@link sortFarToNear} ran; empty for other buckets
	 */
	distances: number[];
	/**
	 * for a sorted bucket, each row's slot's {@link ChainSlot.band}, parallel to {@link distances}: slots sharing
	 * a bucket can differ in it
	 */
	bands: number[];
	/**
	 * the highest priority of an instance this frame: its projected height, px, scaled by the caster priority
	 * in cast-only buckets. textures stream by it
	 */
	pixels: number;
	/** distance from the camera to the nearest instance's bounding sphere this frame, m */
	nearest: number;
	/** Shadow layers reached by at least one listed caster, and a conservative bound for local-light tiles. */
	casterLayers: number;
	casterNear: number;
	/** last frame the bucket had rows */
	frame: number;
	/** whether any row added to the bucket this frame is cross-fading */
	fading: boolean;
	/** for a bucket whose rows the GPU culls, what it gathered this frame; `null` for one of listed {@link rows} */
	gpu: GpuRows | null;
}

/** which hidden draws a view selects */
interface SlotFilter {
	/** select draws of materials in the unsupported look */
	unsupportedMaterials: boolean;
	/** select `DrawRole.Unsupported` stand-ins */
	missingContent: boolean;
}

/** a draw of a chain with a visible material, or a shadow-only draw of one that casts shadows */
export interface ChainSlot {
	lod: number;
	minSquared: number;
	maxSquared: number;
	/** `Math.sqrt(maxSquared)`, precomputed for segment priority capping */
	maxRelative: number;
	geometry: number;
	submesh: number;
	material: number;
	/** First alpha sample needed to draw a visible cutout, independent of geometry residency. */
	mask: number | null;
	/** whether it casts into any shadow layer: its material casts, and its draw flags let it cast into one */
	castsShadows: boolean;
	/** whether it casts into the sharp cascades (`ChainDrawFlags.CastsCascades`) */
	castsRealtime: boolean;
	/** whether it casts into the far layer (`ChainDrawFlags.CastsStatic`) */
	castsStatic: boolean;
	/** bitmask of shadow layers this slot can cast into (bits `0..SHADOW_LAYERS-1`) */
	casterBits: number;
	/** {@link SlotFlags} precomputed for GPU culling */
	gpuFlags: number;
	/**
	 * what hides the draw: `material` for a material in the unsupported look ({@link
	 * SlotFilter.unsupportedMaterials}), `stand-in` for a `DrawRole.Unsupported` draw ({@link
	 * SlotFilter.missingContent}), `null` for neither
	 */
	hiddenBy: 'material' | 'stand-in' | null;
	/** whether the draw is a shadow proxy, which only the shadow passes draw, even for instances in view */
	shadowOnly: boolean;
	/** whether the GPU can cull its rows: a mesh in the opaque or alpha-tested queue */
	gpuCullable: boolean;
	/**
	 * whether the transparent pass draws it, far to near by instance (`SORTED_RANGES`): its rows keep their
	 * distances and skip the shadow layers' grouping, which only shadow casters need
	 */
	sorted: boolean;
	/** for a sorted slot, its draw's {@link sortBand}: lower bands draw first, whatever their distance */
	band: number;
	/** the particle system the draw plays, whose particles stand in for the instance; `null` for a mesh */
	particles: number | null;
	/** the slot's buckets, once they had rows, by {@link bucketIndex} */
	buckets: (MeshBucket | null)[];
}

/** @returns {@link ChainSlot.hiddenBy} for a draw of `role` drawn with `look` */
const hiddenByOf = (role: DrawRole, look: MaterialLook): ChainSlot['hiddenBy'] => {
	if (role === DrawRole.Unsupported) {
		return 'stand-in';
	}
	return look.unsupported ? 'material' : null;
};

/**
 * @param slot a chain slot
 * @param filter which hidden draws the view selects
 * @returns whether the view's options skip the slot
 */
export const slotHidden = (slot: ChainSlot, filter: SlotFilter): boolean => {
	switch (slot.hiddenBy) {
		case 'material': {
			return !filter.unsupportedMaterials;
		}
		case 'stand-in': {
			return !filter.missingContent;
		}
		case null: {
			return false;
		}
	}
};

/**
 * @param mirrored 1 for mirrored instances, 0 for unmirrored
 * @param castOnly whether the instances only cast shadows
 * @returns the index of a slot's bucket of listed rows
 */
export const bucketIndex = (mirrored: 0 | 1, castOnly: boolean): number => mirrored + (castOnly ? 2 : 0);

/** a slot's buckets: those of listed rows by {@link bucketIndex}, then those the GPU culls */
const BUCKET_VARIANTS = 8;

/**
 * @param mirrored 1 for mirrored instances, 0 for unmirrored
 * @param shadowOnly whether the slot is a shadow proxy, whose rows only cast shadows
 * @returns the index of a slot's bucket whose rows the GPU culls; its rows out of view share it, as casters
 */
export const gpuBucketIndex = (mirrored: 0 | 1, shadowOnly: boolean): number =>
	4 + mirrored + (shadowOnly ? 2 : 0);

/** scratch arrays reused by {@link sortFarToNear} to avoid per-bucket allocations */
const sortRunStarts: number[] = [];
const sortRunEnds: number[] = [];
const sortRunOrder: number[] = [];
const sortRows: number[] = [];
const sortBands: number[] = [];
const sortDistances: number[] = [];

/**
 * orders a sorted bucket's rows by their {@link MeshBucket.bands}, then far to near by their
 * {@link MeshBucket.distances}, all in place. rows of one instance (a particle system's particles) share its
 * distance and keep their order; grouping contiguous identical `(band, distance)` runs sorts particle buckets
 * by emitter count rather than particle count
 *
 * @param bucket a bucket of a {@link ChainSlot.sorted} slot, its rows all in the last group
 */
export const sortFarToNear = (bucket: MeshBucket): void => {
	const rows = bucket.rows[SHADOW_LAYERS];
	const { bands, distances } = bucket;
	const n = distances.length;
	if (n <= 1) {
		return;
	}
	let sorted = true;
	for (let i = 1; i < n; i++) {
		if (bands[i - 1] > bands[i] || (bands[i - 1] === bands[i] && distances[i - 1] < distances[i])) {
			sorted = false;
			break;
		}
	}
	if (sorted) {
		return;
	}
	// group contiguous equal (band, distance) runs so particle buckets sort ~10s of emitters instead of 1000s of rows
	let runCount = 0;
	let runStart = 0;
	let prevBand = bands[0];
	let prevDist = distances[0];
	for (let i = 1; i < n; i++) {
		const b = bands[i];
		const d = distances[i];
		if (b !== prevBand || d !== prevDist) {
			sortRunStarts[runCount] = runStart;
			sortRunEnds[runCount] = i;
			sortRunOrder[runCount] = runCount;
			runCount++;
			runStart = i;
			prevBand = b;
			prevDist = d;
		}
	}
	sortRunStarts[runCount] = runStart;
	sortRunEnds[runCount] = n;
	sortRunOrder[runCount] = runCount;
	runCount++;
	sortRunOrder.length = runCount;
	// stable, so equal-distance emitters keep their order
	sortRunOrder.sort((a, b) => {
		const ia = sortRunStarts[a];
		const ib = sortRunStarts[b];
		return bands[ia] - bands[ib] || distances[ib] - distances[ia];
	});
	for (let i = 0; i < n; i++) {
		sortRows[i] = rows[i];
		sortBands[i] = bands[i];
		sortDistances[i] = distances[i];
	}
	let out = 0;
	for (let r = 0; r < runCount; r++) {
		const idx = sortRunOrder[r];
		const from = sortRunStarts[idx];
		const to = sortRunEnds[idx];
		for (let i = from; i < to; i++) {
			rows[out] = sortRows[i];
			bands[out] = sortBands[i];
			distances[out] = sortDistances[i];
			out++;
		}
	}
};

/** buckets without rows for this many frames are dropped */
export const BUCKET_LIFETIME = 600;

/** what {@link MeshBuckets} reads */
interface MeshBucketsInit {
	/** LOD-chain templates */
	chains: readonly Chain[];
	/** the geometry table */
	geometries: GeometryIndex;
	/** by material id */
	looks: LazyMaterialLooks;
	stream: GeometryStream;
}

/** each chain's drawn slots, and the buckets their instances go to */
export class MeshBuckets {
	#chains: readonly Chain[];
	#geometries: GeometryIndex;
	/** by material id */
	#looks: LazyMaterialLooks;
	/** the material id `DrawRole.Unsupported` draws take, one past the package's */
	#standIn: number;
	/** the look stand-ins draw with, at {@link #standIn} */
	#standInLook = unsupportedLook();
	#stream: GeometryStream;
	#buckets = new Map<number, MeshBucket>();
	#sweep?: MapIterator<[number, MeshBucket]>;
	#sweepStep = 0;
	/** the slots each bucket is remembered by, cleared when it's pruned */
	#cachedBy = new Map<MeshBucket, ChainSlot[]>();
	/** drawn draws per chain, built on first use */
	#slots: (ChainSlot[] | null)[];
	/** per chain, 1 when its instances draw their box while no LOD is resident, set with {@link #slots} */
	#boxes: Uint8Array;

	/** @param init tables and residency */
	constructor(init: MeshBucketsInit) {
		this.#chains = init.chains;
		this.#geometries = init.geometries;
		this.#standIn = init.looks.count;
		this.#looks = init.looks;
		this.#stream = init.stream;
		// filled up front: an array written at scattered indices turns into a slow dictionary
		this.#slots = Array.from({ length: init.chains.length }, () => null);
		this.#boxes = new Uint8Array(init.chains.length);
	}

	/** @returns a material's look, the stand-ins' at {@link #standIn}, or `undefined` past it */
	#lookOf(material: number): MaterialLook | undefined {
		if (material === this.#standIn) {
			return this.#standInLook;
		}
		return material < this.#standIn ? this.#looks.look(material) : undefined;
	}

	/** @returns a material's render queue, 0 for the stand-ins, which draw opaque */
	#renderQueueOf(material: number): number {
		return material < this.#standIn ? this.#looks.renderQueue(material) : 0;
	}

	/**
	 * a decal's projection volume or an emitter's bounds can cover an entire street. only use a solid stand-in
	 * when the chain contains an actual visible surface.
	 *
	 * @param chain chain index, whose {@link slots} were built
	 * @returns whether the chain's instances in view draw their box while none of their LODs is resident
	 */
	drawsBox(chain: number): boolean {
		return this.#boxes[chain] === 1;
	}

	/**
	 * draws whose geometry wasn't converted, materials the game draws nothing visible with, and shadow-only
	 * draws whose material casts no shadow are dropped
	 *
	 * @param chain chain index
	 * @returns the chain's drawn slots, built on first use
	 */
	slots(chain: number): ChainSlot[] {
		let slots = this.#slots[chain];
		if (slots === null) {
			slots = [];
			let surface = false;
			for (const draw of this.#chains[chain].draws) {
				if (this.#geometries.blob(draw.geometry) === null) {
					continue;
				}
				const material = draw.role === DrawRole.Unsupported ? this.#standIn : draw.material;
				const look = material === null ? undefined : this.#lookOf(material);
				const shadowOnly = draw.role === DrawRole.ShadowOnly;
				const layers = {
					realtime: (draw.flags & ChainDrawFlags.CastsCascades) !== 0,
					static: (draw.flags & ChainDrawFlags.CastsStatic) !== 0,
				};
				const castsShadows = (look?.castsShadows ?? false) && (layers.realtime || layers.static);
				// a proxy's material is never seen, only whether it casts
				if (material === null || look === undefined || (shadowOnly ? !castsShadows : !look.drawn)) {
					continue;
				}
				surface ||= !shadowOnly && (look.flags & LookFlags.Effect) === 0;
				const castsRealtime = castsShadows && layers.realtime;
				const castsStatic = castsShadows && layers.static;
				const casterBits =
					(castsRealtime ? (1 << (SHADOW_LAYERS - 1)) - 1 : 0) | (castsStatic ? 1 << (SHADOW_LAYERS - 1) : 0);
				const gpuFlags =
					(castsShadows ? SlotFlags.Casts : 0) |
					(shadowOnly ? SlotFlags.ShadowOnly : 0) |
					(castsRealtime ? SlotFlags.Realtime : 0) |
					(castsStatic ? SlotFlags.Static : 0);
				const sorted = SORTED_RANGES.has(look.queue) || look.afterDof !== null;
				slots.push({
					lod: draw.lod,
					minSquared: draw.minSquared,
					maxSquared: draw.maxSquared,
					maxRelative: Math.sqrt(draw.maxSquared),
					geometry: draw.geometry,
					submesh: draw.submesh,
					material,
					mask: !shadowOnly && look.queue === 'cutout' ? alphaTextureOf(look) : null,
					castsShadows,
					castsRealtime,
					castsStatic,
					casterBits,
					gpuFlags,
					hiddenBy: hiddenByOf(draw.role, look),
					shadowOnly,
					gpuCullable: draw.particles === null && !sorted,
					sorted,
					band: sortBand(draw.sortingLayer, draw.sortingOrder, this.#renderQueueOf(material)),
					particles: draw.particles,
					buckets: Array.from({ length: BUCKET_VARIANTS }, () => null),
				});
			}
			this.#slots[chain] = slots;
			const box = surface && !slots.some((slot) => slot.particles !== null);
			this.#boxes[chain] = box ? 1 : 0;
		}
		return slots;
	}

	/**
	 * @param slot a chain slot whose geometry has a stream item
	 * @param index the bucket, by {@link bucketIndex} or {@link gpuBucketIndex}
	 * @returns the slot's bucket, created and remembered by the slot on first use
	 * @throws {Error} if the slot's geometry was never requested
	 */
	bucketOf(slot: ChainSlot, index: number): MeshBucket {
		const { geometry, submesh, material } = slot;
		const key = ((geometry * 256 + submesh) * 65_536 + material) * BUCKET_VARIANTS + index;
		let bucket = this.#buckets.get(key);
		if (bucket === undefined) {
			const indirect = index >= 4;
			const blob = this.#geometries.blob(geometry);
			const item = blob === null ? undefined : this.#stream.get(blob);
			if (item === undefined) {
				throw new Error(`geometry ${geometry} has no stream item`);
			}
			// a slot's material has a look, or the slot wouldn't have been made
			const look = this.#lookOf(material) ?? unsupportedLook();
			const mirrored = (index & 1) === 1;
			const castOnly = (index & 2) === 2;
			let cullIndex = 0;
			if (look.cull === 'back') {
				cullIndex = mirrored ? 2 : 1;
			} else if (look.cull === 'front') {
				cullIndex = mirrored ? 1 : 2;
			}
			bucket = {
				geometry: item,
				submesh,
				material,
				look,
				mirrored,
				castOnly,
				cullIndex,
				shadowRank: (castOnly ? 0 : 2) + (look.castsShadows ? 0 : 1),
				rows: indirect ? [] : Array.from({ length: SHADOW_LAYERS + 1 }, () => []),
				distances: [],
				bands: [],
				pixels: 0,
				nearest: Infinity,
				casterLayers: 0,
				casterNear: Infinity,
				frame: -1,
				fading: false,
				gpu: indirect
					? {
							index: -1,
							rows: 0,
							layerRows: new Array<number>(SHADOW_LAYERS).fill(0),
							casterNear: Infinity,
							feedback: null,
						}
					: null,
			};
			this.#buckets.set(key, bucket);
		}
		slot.buckets[index] = bucket;
		let cached = this.#cachedBy.get(bucket);
		if (cached === undefined) {
			cached = [slot];
			this.#cachedBy.set(bucket, cached);
		} else {
			cached.push(slot);
		}
		return bucket;
	}

	/**
	 * drops buckets without rows for {@link BUCKET_LIFETIME} frames, and the slots' references to them
	 *
	 * @param frame the current frame
	 */
	prune(frame: number): void {
		// A long flight can leave tens of thousands of entries. Walk one
		// generation over its lifetime, rechecking use before releasing a slot.
		// Restart at the next boundary even if new entries extended the iterator.
		if (frame % BUCKET_LIFETIME === 0) {
			this.#sweep = this.#buckets.entries();
			this.#sweepStep = Math.ceil(this.#buckets.size / BUCKET_LIFETIME);
		}
		const sweep = this.#sweep;
		if (!sweep) return;
		for (let i = 0; i < this.#sweepStep; i++) {
			const next: IteratorResult<[number, MeshBucket], undefined> = sweep.next();
			if (next.done) {
				this.#sweep = undefined;
				break;
			}
			const key: number = next.value[0];
			const bucket: MeshBucket = next.value[1];
			if (bucket.frame >= frame - BUCKET_LIFETIME) {
				continue;
			}
			this.#buckets.delete(key);
			// only the slots that hold it look it up again, rather than every slot
			const index = key % BUCKET_VARIANTS;
			for (const slot of this.#cachedBy.get(bucket) ?? []) {
				if (slot.buckets[index] === bucket) {
					slot.buckets[index] = null;
				}
			}
			this.#cachedBy.delete(bucket);
		}
	}
}
