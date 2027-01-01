import type { ReadyTexture } from '@endfield/noclip-format/textures';

import {
	type TextureBinding,
	type TextureStore,
	canSynthesizeMips,
} from '../render/textures/texture-store.ts';

import type { StreamManager } from './stream-manager.ts';

/** what texture requests ask of the stream */
export type TextureStream = Pick<StreamManager, 'want' | 'markUsed' | 'isReady' | 'discard' | 'saturated'>;

/** what texture requests ask of the texture store */
export type RequestedTextures = Pick<
	TextureStore,
	'streamable' | 'integrated' | 'waiting' | 'blendsLevels'
> & { readonly maxTexels: number };

/** how a texture is bound */
export type TextureKind = '2d' | 'cube' | '2d-array' | '3d';

/**
 * requests pieces coarse first through the target level and keeps the integrated ones in use. a piece
 * arriving before a coarser one waits in the store, so the levels the view needs take one round trip rather
 * than one per piece; a texture's pieces mostly sit side by side in one archive, so they're usually read
 * together too
 */
const requestPieces = (
	stream: TextureStream,
	textures: RequestedTextures,
	id: number,
	entry: ReadyTexture,
	requested: number,
	priority: number,
): void => {
	const pieces = entry.pieces;
	const integrated = textures.integrated(id);
	// mip dimensions round down. always fetch the tail, even for single-level sky textures.
	const cap = textures.maxTexels;
	let level = requested;
	if (cap > 0) {
		const side = Math.max(entry.width, entry.height);
		while (level + 1 < entry.mipCount && side >> level > cap) {
			level++;
		}
	}
	if (canSynthesizeMips(entry) && pieces.length > 1) {
		let targetIdx = pieces.length - 1;
		for (let i = 0; i < pieces.length; i++) {
			if (pieces[i].firstLevel <= level) {
				targetIdx = i;
				break;
			}
		}
		// a jump can satisfy the target with a finer piece and no backing blob
		// for the target itself. keep that source until a coarser level is
		// requested under memory pressure, or reduction can never free a mip.
		for (let i = 0; i < integrated; i++) {
			if (i > targetIdx && stream.saturated) {
				break;
			}
			if (stream.markUsed(pieces[i].blob) && i >= targetIdx) {
				break;
			}
		}
		if (targetIdx >= integrated) {
			const blob = pieces[targetIdx].blob;
			if (stream.isReady(blob) && !textures.waiting(id, targetIdx)) {
				stream.discard(blob);
			}
			stream.want(blob, priority / (1 + targetIdx));
		}
		return;
	}
	for (let i = 0; i < pieces.length; i++) {
		const piece = pieces[i];
		const blob = piece.blob;
		if (i < integrated) {
			stream.markUsed(blob);
		} else {
			// a piece left over from before a coarser one was evicted lost its levels: fetch it again
			if (stream.isReady(blob) && !textures.waiting(id, i)) {
				stream.discard(blob);
			}
			stream.want(blob, priority / (1 + i));
		}
		if (piece.firstLevel <= level) {
			break;
		}
	}
};

/** mip levels an unseen material's textures stop short of what its size on screen asks for */
const UNSEEN_LEVELS = 2;
/** the largest level an unseen material's textures load, texels a side */
const UNSEEN_TEXELS = 256;
/** `Math.log2(UNSEEN_TEXELS)` */
const UNSEEN_LOG2 = Math.log2(UNSEEN_TEXELS);
// feedback can retain a single sample across two 400 ms windows. give new
// materials the next level only after sustained demand during a fast flyby.
// a stopped or slow camera requests the exact sampled levels immediately.
const CRUISE_LOG2 = Math.log2(512);
const PROMOTE_MS = 900;
// Start a separate clock for each large level. A 512 px material can stay in
// view for minutes while asking for 2K for just one feedback window.
const PASSING_MS = 2100;
// A distant texture passing the close-up threshold for one readback must
// not inherit several seconds of near demand. Its 512 level stays immediate.
const CLOSE_UP_MS = 320;
const FINE_MS = [
	{ near: 1400, far: 3800 }, // 1K
	{ near: 2400, far: 5500 }, // 2K
	{ near: 3400, far: 7200 }, // 4K and up
];

/** requests textures of one texture store, deduplicating repeated requests within a frame */
export class TextureRequests {
	#stream: TextureStream;
	#textures: RequestedTextures;
	/** current frame from {@link beginFrame}, or -1 when deduplication is off */
	#frame = -1;
	/** per texture id: cached 2D entry (`undefined` until first asked) */
	#entries: (ReadyTexture | null | undefined)[] = [];
	/** per texture id: cached `Math.log2(Math.max(width, height))` */
	#log2Side = new Float32Array(0);
	/** per texture id: last frame requested, finest level requested, and highest priority requested */
	#reqFrame = new Int32Array(0);
	#reqLevel = new Uint8Array(0);
	#reqPriority = new Float32Array(0);
	#fineSince = new Float64Array(0);
	#nearSince = new Float64Array(0);
	#higherSince = new Float64Array(0);
	#pending: number[] = [];

	/**
	 * @param stream residency
	 * @param textures the texture store the textures integrate into
	 */
	constructor(stream: TextureStream, textures: RequestedTextures) {
		this.#stream = stream;
		this.#textures = textures;
	}

	/** Empty indirect draws cannot reject a material still waiting for its first mask. */
	waitingForMask(id: number | null): boolean {
		return id !== null && !this.#textures.integrated(id) && this.#entry2d(id) !== null;
	}

	/**
	 * starts collecting requests from buckets that may share the same texture
	 *
	 * @param frame the current frame number
	 */
	beginFrame(frame: number): void {
		this.#frame = frame;
	}

	/**
	 * request each 2D texture once, so a coarse use cannot start a redundant direct-jump read.
	 *
	 * @param phase focus on the first useful draw or refine according to dwell time during flight
	 */
	flush(phase: {
		cruiseTime?: number;
		foregroundPending?: boolean;
		flyby?: boolean;
		lastPan?: number;
	} = {}): void {
		const { cruiseTime, foregroundPending } = phase;
		for (const id of this.#pending) {
			const entry = this.#entries[id];
			if (entry) {
				let level = this.#reqLevel[id];
				// A native BC texture has to fetch its original tail anyway. Make
				// the whole view drawable before a single fine mip fills the link.
				if (foregroundPending && !canSynthesizeMips(entry)) {
					level = Math.max(level, entry.pieces[0].firstLevel);
				}
				const excess = Math.ceil(this.#log2Side[id]) - CRUISE_LOG2 - level;
				if (excess < 0) {
					this.#fineSince[id] = Infinity;
				} else if (cruiseTime === undefined) {
					// a camera that starts moving should not cancel an existing refinement.
					this.#fineSince[id] = -Infinity;
				} else {
					// A stationary request does not establish dwell time after the camera starts moving.
					const since = phase.flyby && this.#fineSince[id] === -Infinity
						? cruiseTime : Math.min(this.#fineSince[id], cruiseTime);
					this.#fineSince[id] = since;
					if (phase.flyby) {
						// A single readback can linger across two feedback windows. Promote nearby
						// materials sooner and always lift the cap while demand persists in flight.
						const near = this.#reqPriority[id] >= 2048;
						// Feedback from the previous direction may still name the same
						// material. Keep resident levels, but time new upgrades in this view.
						const visibleSince = Math.max(since, phase.lastPan ?? -Infinity);
						const limit = this.#sustainedLimit(id, excess, cruiseTime, visibleSince, near);
						const cap = Math.min(entry.mipCount - 1, Math.ceil(this.#log2Side[id]) - limit);
						const ready = entry.pieces[this.#textures.integrated(id) - 1]?.firstLevel ?? cap;
						level = Math.max(level, Math.min(cap, ready));
					} else if (since !== -Infinity) {
						const passing = cruiseTime - since < PROMOTE_MS && !canSynthesizeMips(entry);
						level = Math.min(entry.mipCount - 1, level + excess + Number(passing));
					}
				}
				requestPieces(this.#stream, this.#textures, id, entry, level, this.#reqPriority[id]);
			}
		}
		this.#pending.length = 0;
	}

	/** Largest requested side (log2) with continuous evidence at that level. */
	#sustainedLimit(id: number, excess: number, now: number, since: number, near: boolean): number {
		let limit = near || now - since >= PASSING_MS ? CRUISE_LOG2 : UNSEEN_LOG2;
		this.#nearSince[id] = near ? Math.max(since, Math.min(now, this.#nearSince[id])) : Infinity;
		const sustained = now - this.#nearSince[id] >= CLOSE_UP_MS;
		for (let i = 0; i < FINE_MS.length; i++) {
			const slot = id * FINE_MS.length + i;
			// `since` restarts after a stop or a missed traversal. A coarser
			// sample clears only the timers above its own resolution.
			const start = i < excess ? Math.max(since, Math.min(now, this.#higherSince[slot])) : Infinity;
			this.#higherSince[slot] = start;
			if (now - start >= (sustained ? FINE_MS[i].near : FINE_MS[i].far)) {
				limit = CRUISE_LOG2 + (i === FINE_MS.length - 1 ? excess : i + 1);
			}
		}
		return limit;
	}

	/** ensures per-texture caches cover `id` */
	#grow(id: number): void {
		const next = Math.max(id + 1, this.#reqFrame.length * 2, 1024);
		const reqFrame = new Int32Array(next).fill(-1);
		reqFrame.set(this.#reqFrame);
		this.#reqFrame = reqFrame;
		const reqLevel = new Uint8Array(next);
		reqLevel.set(this.#reqLevel);
		this.#reqLevel = reqLevel;
		const reqPriority = new Float32Array(next);
		reqPriority.set(this.#reqPriority);
		this.#reqPriority = reqPriority;
		const fineSince = new Float64Array(next).fill(Infinity);
		fineSince.set(this.#fineSince);
		this.#fineSince = fineSince;
		const nearSince = new Float64Array(next).fill(Infinity);
		nearSince.set(this.#nearSince);
		this.#nearSince = nearSince;
		const higherSince = new Float64Array(next * FINE_MS.length).fill(Infinity);
		higherSince.set(this.#higherSince);
		this.#higherSince = higherSince;
		const log2Side = new Float32Array(next);
		log2Side.set(this.#log2Side);
		this.#log2Side = log2Side;
	}

	/** @returns cached 2D streamable entry for `id`, populating `#log2Side[id]` on first lookup */
	#entry2d(id: number): ReadyTexture | null {
		let entry = this.#entries[id];
		if (entry !== undefined) {
			return entry;
		}
		entry = this.#textures.streamable(id, '2d');
		this.#entries[id] = entry;
		if (entry !== null) {
			if (id >= this.#log2Side.length) {
				this.#grow(id);
			}
			this.#log2Side[id] = Math.log2(Math.max(entry.width, entry.height));
		}
		return entry;
	}

	/** Combine the finest level and highest priority, which can come from different materials. */
	#request(id: number, entry: ReadyTexture, level: number, priority: number): void {
		const frame = this.#frame;
		if (frame >= 0 && this.#entries[id] === entry) {
			if (this.#reqFrame[id] === frame) {
				this.#reqLevel[id] = Math.min(level, this.#reqLevel[id]);
				this.#reqPriority[id] = Math.max(priority, this.#reqPriority[id]);
			} else {
				this.#pending.push(id);
				if (this.#reqFrame[id] !== frame - 1) {
					this.#fineSince[id] = Infinity;
				}
				this.#reqFrame[id] = frame;
				this.#reqLevel[id] = level;
				this.#reqPriority[id] = priority;
			}
			return;
		}
		requestPieces(this.#stream, this.#textures, id, entry, level, priority);
	}

	/**
	 * requests a 2D texture's pieces coarse to fine, up to the level its largest on-screen use needs: about one
	 * texel per pixel across the object, scaled by how often the UVs tile
	 *
	 * @param id texture id
	 * @param pixels the use's on-screen size, px
	 * @param uvScale how often the UVs tile across the object
	 * @param priority the priority
	 */
	forPixels(id: number, pixels: number, uvScale: number, priority: number): void {
		const entry = this.#entry2d(id);
		if (entry === null) {
			return;
		}
		const texels = Math.max(entry.width, entry.height) * uvScale;
		const level = Math.min(
			entry.mipCount - 1,
			Math.max(0, Math.floor(Math.log2(texels / Math.max(pixels, 1)))),
		);
		this.#request(id, entry, level, priority);
	}

	/**
	 * requests the coarse levels of a 2D texture whose material is drawn but had no pixel read back (hidden
	 * behind something, or about to show): {@link UNSEEN_LEVELS} coarser than {@link forPixels} would, and no
	 * level over {@link UNSEEN_TEXELS} a side, so that what comes into sight isn't a smear while its levels
	 * load
	 *
	 * @param id texture id
	 * @param pixels the use's on-screen size, px
	 * @param uvScale how often the UVs tile across the object
	 * @param priority the priority
	 */
	forUnseen(id: number, pixels: number, uvScale: number, priority: number, tailOnly = false): void {
		const entry = this.#entry2d(id);
		if (entry === null) {
			return;
		}
		const side = Math.max(entry.width, entry.height);
		const log2Side = this.#log2Side[id];
		const level = Math.min(
			entry.mipCount - 1,
			Math.max(
				0,
				Math.floor(Math.log2((side * uvScale) / Math.max(pixels, 1))) + UNSEEN_LEVELS,
				Math.ceil(log2Side - UNSEEN_LOG2),
			),
		);
		// A speculative opaque draw needs just its packed tail. Real feedback
		// still wins through the ordinary finest-level merge in #request.
		this.#request(id, entry, tailOnly ? entry.pieces[0].firstLevel : level, priority);
	}

	/**
	 * requests a 2D texture's pieces coarse to fine, up to the finest level the frames just drawn sampled
	 *
	 * @param id texture id
	 * @param steps how many quarter mip levels below one UV unit per pixel the finest sample's footprint was
	 *   (`MipSteps.steps`)
	 * @param uvScale how often the material tiles the texture across a UV unit
	 * @param bias mip levels coarser than sampled to stop at
	 * @param priority the priority
	 */
	forFootprint(id: number, steps: number, uvScale: number, bias: number, priority: number): void {
		const entry = this.#entry2d(id);
		if (entry === null) {
			return;
		}
		// the level of detail the GPU computes: the footprint in texels of the longer side, which also holds for
		// the shorter
		const lod =
			(uvScale === 1 ? this.#log2Side[id] : Math.log2(Math.max(entry.width, entry.height) * uvScale)) -
			steps * 0.25;
		// a sampler that blends neighbouring levels reads the finer of the two; one that doesn't rounds
		const sampled = Math.floor(this.#textures.blendsLevels(id) ? lod : lod + 0.5);
		const level = Math.min(entry.mipCount - 1, Math.max(0, sampled + Math.ceil(bias)));
		this.#request(id, entry, level, priority);
	}

	/**
	 * requests all levels allowed by the texture cap, as {@link streamWholeTexture} does
	 *
	 * @param id texture id, or `null` for none
	 * @param kind the kind it's bound as
	 * @param priority the priority
	 * @returns the texture, or `null` without a texture streamable as that kind
	 */
	whole(id: number | null, kind: TextureKind, priority: number): ReadyTexture | null {
		if (id === null) {
			return null;
		}
		const entry = this.#textures.streamable(id, kind);
		if (entry !== null) {
			this.#request(id, entry, 0, priority);
		}
		return entry;
	}
}

/** a texture streamed whole by {@link streamWholeTexture} */
export interface StreamedTexture {
	entry: ReadyTexture;
	/** `null` until its tail arrives */
	binding: TextureBinding | null;
}

/**
 * requests all levels allowed by the texture cap, or only the levels the shader can sample.
 *
 * @param request the stream, the texture store, the texture id (or `null` for none), the kind it's bound as
 *   and the priority
 * @returns the texture and its current binding, or `null` without a texture streamable as that kind
 */
export const streamWholeTexture = (request: {
	stream: TextureStream;
	textures: TextureStore;
	id: number | null;
	kind: TextureKind;
	priority: number;
	/** Finest sampled mip, e.g. for a sky body with a known angular footprint. */
	level?: number;
}): StreamedTexture | null => {
	const { stream, textures, id, kind, priority } = request;
	if (id === null) {
		return null;
	}
	const entry = textures.streamable(id, kind);
	if (entry === null) {
		return null;
	}
	requestPieces(stream, textures, id, entry, request.level ?? 0, priority);
	return { entry, binding: textures.binding(id) };
};
