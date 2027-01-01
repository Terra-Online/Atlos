import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import { CORE_ARCHIVE_INDEX } from '@endfield/noclip-format/manifest';
import { FOCUS_BYTES, FOCUS_MEMBERS, validFocus } from '@endfield/noclip-format/oem';

import { openBlobCache, type BlobCache } from '../package/blob-cache.ts';
import { rangeKey, readBlobRanges } from '../package/cached-blob-reads.ts';
import { decodeBytes, type DecodePool, DecoderLost, SharedBytes } from '../package/decode-pool.ts';
import type { Decoded } from '../package/decode-protocol.ts';
import { type ByteRange, PackageChangedError } from '../package/package-source.ts';
import type { ViewerPackage } from '../package/viewer-package.ts';
import type { Resident } from '../render/core/resident.ts';
import type { TextureStore } from '../render/textures/texture-store.ts';

import { BlobCoalescer } from './coalesce.ts';
import { orderForEviction } from './eviction-order.ts';
import {
	RESIDENT_KINDS,
	type ResidencyHandlers,
	decodeJob,
	releaseResident,
	uploadResident,
} from './residency.ts';
import { StreamVisibility } from './stream-visibility.ts';

// #region types

/** lifecycle of a blob; `fetched` blobs wait for a decode slot */
export type ItemState =
	| 'idle'
	| 'queued'
	| 'fetching'
	| 'fetched'
	| 'decoding'
	| 'uploading'
	| 'ready'
	| 'failed';

/**
 * reads of a blob that may fail before the blob fails for good: a dev server under load now and then answers
 * a range request with no bytes
 */
const MAX_READ_FAILURES = 3;

/** a blob the viewer has asked for at some point */
export interface ContentItem {
	blob: number;
	kind: BlobKind;
	/** Preserve the eviction grace of small BC mip tails after expansion to RGBA. */
	coarseTexture: boolean;
	/** index of the archive holding the blob */
	archive: number;
	state: ItemState;
	/** part of the always-resident coarse layer */
	pinned: boolean;
	/** highest priority requested in {@link wantedFrame} */
	priority: number;
	wantedFrame: number;
	/** last frame it was used: wanted or marked used while resident, or uploaded */
	usedFrame: number;
	/** failed reads so far; a read fails the blob only after {@link MAX_READ_FAILURES} */
	readFailures: number;
	/** Start of continuous demand for a missing shard during a flyby. */
	queuedAt?: number;
	/** Last visibility cancellation, independent of network failures. */
	cancelledFrame?: number;
	decoded: Decoded | null;
	uploadBytes: number;
	/** set exactly while the item is `ready` */
	resident: Resident | null;
}

/** counters for the UI */
export interface StreamStats {
	queued: number;
	requestsInFlight: number;
	decoding: number;
	uploading: number;
	residentBytes: number;
	pinnedBytes: number;
	downloadedBytes: number;
	requests: number;
	evictions: number;
	failed: number;
	/** a shard no longer matches the manifest (re-packed since opening); fetching has stopped */
	packageChanged: boolean;
}

/** tunables */
export interface StreamOptions {
	/** Do not allow opening or cruise bursts to bypass the conservative slot limit. */
	guarded?: boolean;
	/** GPU byte budget for streamed content (pinned content counts towards it but is never evicted) */
	budgetBytes: number;
	/** shard range reads in flight at most */
	maxRequests: number;
	/** bytes uploaded per frame at most */
	uploadBytesPerFrame: number;
}

// #endregion

/**
 * fetched blobs, and blobs in range reads, kept waiting for a decode slot at most; past it no new reads
 * start. fetching runs ahead of decoding, and blobs waiting in a long line would be decoded long after the
 * camera moved on, while the ones it wants now wait behind them
 */
const MAX_UNDECODED = 384;
/**
 * raw bytes being decoded or decoded and waiting to upload at most (but always one blob): a few frames of the
 * upload budget. the workers decode faster than frames upload, and what's decoded sits in memory until then
 */
const DECODED_BACKLOG_BYTES = 64 * 2 ** 20;
/** fetched or decoded blobs nobody has wanted for this many frames are dropped instead of decoded or uploaded */
const STALE_FRAMES = 30;
/**
 * time a frame spends on unpinned uploads at most, ms. uploads cost per item more than per byte (buffer and
 * texture creation, instance rows), so the byte budget alone would let bursts of a hundred land on one frame
 */
const UPLOAD_MS = 2;

/**
 * ranges one request reads at most: a queue of thousands of blobs spread over an archive is bound by the
 * round trips, not the bytes, and a source that can answer several ranges at once takes one for all of them
 */
const REQUEST_RANGES = 32;
/** bytes one request reads at most (but always a whole range), so what's most wanted isn't held up behind it */
const REQUEST_BYTES = 2 * 1024 * 1024;
// Keep the request queue responsive to a change of view. In particular, a
// full-resolution mip can exceed the whole working set of foreground meshes.
const FOREGROUND_READ_BYTES = 256 * 1024;
/** Leave room for visible surfaces while a fast turn sweeps across transient detail. */
const FLYBY_CONFIRM_MS = 75;
const ZOOM_SETTLE_MS = 140;
/** Run with the smaller travel window for one turn after discarding a substantial read. */
const TURN_RECOVERY_MS = 750;
const CANCEL_BACKOFF_BYTES = 64 * 1024;
/** Above screen-space priorities, below the pinned core. */
const FOCUS_PRIORITY = 1e9;
const COVERAGE_PRIORITY = FOCUS_PRIORITY / 100;
/** Shared lighting and weather lookups can affect most pixels even at a distance. */
export const SCENE_PRIORITY = 1e6;

// Loading terrain pages and instance lists reveals the next set of visible
// meshes. Keep those dependencies ahead of one-off draws and large fine mips.
const openingPriority = (item: ContentItem): number => {
	const kind = item.kind;
	if (kind === BlobKind.TerrainHeights || kind === BlobKind.TerrainSurface ||
		kind === BlobKind.TerrainSplat || kind === BlobKind.Instances) {
		return item.priority + 2 * COVERAGE_PRIORITY;
	}
	if (kind !== BlobKind.Texture || item.coarseTexture || item.priority >= SCENE_PRIORITY) {
		return item.priority + COVERAGE_PRIORITY;
	}
	return item.priority;
};

/** Small coarse tails get extra eviction grace because finer levels depend on them. */
const COARSE_TEXTURE_MAX_BYTES = 64 * 1024;
/** fraction of budget evicted down to once over budget, avoiding a full-set sort on every subsequent frame */
const EVICT_HEADROOM = 0.9;
/** minimum unused frames for the fast fine-texture eviction pass before falling back to a full sort */
const FAST_EVICT_AGE = 30;
/** time a frame spends releasing evicted blobs at most, ms, preventing multi-thousand-item eviction hitches */
const EVICT_MS = 1.5;
// Reclaim just the large, unused levels during extended travel. Smaller
// levels save little per texture recreation and are valuable on a reversal.
const LARGE_MIP_BYTES = 512 * 1024;
const COLD_FRAMES = 600;
const TRIM_INTERVAL = 6;

/** one request: ranges of one archive, each covering the blobs of a coalesced read */
interface RangeRequest {
	shard: ShardRange;
	reads: { start: number; end: number; members: ContentItem[] }[];
	/** bytes the ranges total */
	bytes: number;
}

/** a fetched blob's stored bytes: a range of its read's bytes */
interface FetchedBytes {
	bytes: SharedBytes;
	offset: number;
	length: number;
}

/** a shard blob's byte range, with what reading its archive needs */
interface ShardRange {
	archive: number;
	/** absolute byte range in the archive, `[start, end)` */
	start: number;
	end: number;
	path: string;
	exact: boolean;
	cacheKey: string | null;
	/** the archive's size, which a read checks to notice a re-packed package */
	archiveSize: number;
}

/** owns every {@link ContentItem} and drives fetch → decode → upload → evict */
export class StreamManager {
	/** Last visible-depth feedback for scheduling scene data. */
	readonly visibility: StreamVisibility;
	readonly options: StreamOptions;
	readonly stats: StreamStats = {
		queued: 0,
		requestsInFlight: 0,
		decoding: 0,
		uploading: 0,
		residentBytes: 0,
		pinnedBytes: 0,
		downloadedBytes: 0,
		requests: 0,
		evictions: 0,
		failed: 0,
		packageChanged: false,
	};
	/** bumped whenever content becomes resident or is evicted, so the frame loop knows to redraw */
	version = 0;

	#package: ViewerPackage;
	/** A named CDN can overlap small reads until the first view settles or the camera leaves. */
	#openingRequests: number;
	readonly #rangeWindow: ViewerPackage['source']['rangeWindow'];
	readonly #openedAt = performance.now();
	#blobCache?: Promise<BlobCache | null>;
	#openingKeys?: ReadonlySet<string>;
	#archiveKeys: (string | null)[];
	#pool: DecodePool;
	#handlers: ResidencyHandlers;
	/** by blob index */
	#items: (ContentItem | undefined)[];
	/** 1 per blob currently in `'ready'` state, for cache-friendly {@link isReady} checks */
	#readyFlags: Uint8Array;
	/** by blob index: the order its item was made in, which breaks eviction ties */
	#created: Int32Array;
	#createdCount = 0;
	/** by blob index: a queued shard blob's byte range, made when it's first queued */
	#ranges: (ShardRange | undefined)[];
	/** groups queued shard blobs into range reads */
	#coalescer: BlobCoalescer;
	/** the queue's blobs and priorities as {@link #dispatch} hands them to the coalescer, reused */
	#queuedBlobs: number[] = [];
	#queuedPriorities = new Float64Array(0);
	#firstView: {
		blobs: Set<number>;
		nearby: Map<number, number>;
		until: number;
		remaining: number;
	} | null = null;
	/** Already admitted first-view reads that still need their instance lists to arrive. */
	#finishingFocus?: Set<number>;
	#dispatchTime = Infinity;
	#refocusing = false;
	#holdFine = false;
	#recoveringUntil = 0;
	#refill?: ReturnType<typeof setTimeout>;
	#decodesPending = false;
	#lastSelection = -Infinity;
	#fetchedBytes = 0;
	#recentBytes = 0;
	#recentAt = performance.now();
	#deliveryRate = 0;
	#isQueued = (blob: number): boolean => {
		const item = this.#items[blob];
		if (item?.state !== 'queued') return false;
		if (this.#firstView) {
			if (this.#firstView.blobs.has(blob)) return true;
			// The point's surface gets first pick. Only overlap prerequisites
			// before it can occlude speculative geometry behind it.
			return !!this.#rangeWindow && !!this.#openingRequests &&
				(item.kind === BlobKind.Instances || item.kind === BlobKind.TerrainHeights || item.pinned);
		}
		if (!item.pinned && item.kind === BlobKind.Texture && !item.coarseTexture) {
			if (this.#holdFine) return false;
			// During the first occlusion samples, transient surfaces can ask
			// for multi-MiB textures. Keep tails and the point's focal batch
			// eligible, and never leave an otherwise idle link waiting.
			if (this.#rangeWindow && this.#openingRequests && this.visibility.pending &&
				this.#package.blobs[blob].length > FOREGROUND_READ_BYTES && this.#inFlight.size > 0) return false;
		}
		if (item.pinned || item.queuedAt === undefined || this.#dispatchTime === Infinity) return true;
		const age = this.#dispatchTime - item.queuedAt;
		if (item.kind === BlobKind.Geometry) {
			if (item.priority >= 512 || !this.#inFlight.size) return true;
			return age >= (item.priority < 128 ? 140 : FLYBY_CONFIRM_MS);
		}
		if (item.kind !== BlobKind.Texture || item.coarseTexture) return true;
		const bytes = this.#package.blobs[blob].length;
		if (bytes <= FOREGROUND_READ_BYTES) return !this.#inFlight.size || age >= FLYBY_CONFIRM_MS;
		// Don't spend the rest of a turn fetching an expensive level for
		// one sample. A fast delivery rate shortens the confirmation, and
		// leaving cruise clears it even when no other read is in flight.
		const rate = Math.max(6 * 2 ** 20, this.#deliveryRate);
		const delay = Math.min(420, FLYBY_CONFIRM_MS + 3500 * bytes / rate);
		return age >= delay;
	};
	/** the ready, unpinned items: what eviction picks from */
	#evictable = new Set<ContentItem>();
	// Restrict opportunistic scans to large texture levels from a cacheable archive.
	#largeMips = new Set<ContentItem>();
	#cacheAvailable = false;
	/** queued shard blobs */
	#queued = new Set<ContentItem>();
	/** queued core blobs, read from memory without a request slot */
	#queuedCore = new Set<ContentItem>();
	/**
	 * fetched blobs' stored bytes, waiting for a decode slot; the most wanted is decoded first. each is a use
	 * of its bytes, which is passed to the pool as a job or released
	 */
	#fetched = new Map<ContentItem, FetchedBytes>();
	/** blobs in range reads under way */
	#fetching = 0;
	#uploads: ContentItem[] = [];
	/** the uploads a frame deferred, reused */
	#deferred: ContentItem[] = [];
	#inFlight = new Set<{
		items: ContentItem[];
		bytes: number;
		abort: AbortController;
		retry: boolean;
		progress?: ByteRange['progress'];
	}>();
	/** cancels the decodes still queued in the pool when the stream is destroyed */
	#decodes = new AbortController();
	/** core reads and decodes under way */
	#working = 0;
	/** raw bytes of the blobs being decoded */
	#decodingBytes = 0;
	/** raw bytes of decoded blobs waiting in {@link #uploads} */
	#uploadingBytes = 0;
	/** reusable scratch for sorting ready-to-decode blobs in {@link #startDecodes} */
	readonly #decodeQueue: ContentItem[] = [];
	/** reusable scratch for sorting eviction candidates in {@link #evict} and {@link #evictForSpace} */
	readonly #evictCandidates: ContentItem[] = [];
	#frame = 0;
	/**
	 * the budget is full of content still in use: unpinned fetches and uploads pause until something falls out
	 * of use, instead of evicting fresh uploads and fetching them again every frame
	 */
	#saturated = false;
	#destroyed = false;

	/**
	 * @param pkg the package
	 * @param pool decode workers
	 * @param handlers how each kind of blob is decoded, made resident and freed
	 * @param options tunables; read every frame, so callers may change them
	 */
	constructor(pkg: ViewerPackage, pool: DecodePool, handlers: ResidencyHandlers, options: StreamOptions) {
		this.#package = pkg;
		// One logical read can fan out across shards or fall back to single ranges.
		if (options.guarded) pkg.source.limitRequests?.(options.maxRequests);
		this.#openingRequests = Math.min(pkg.source.openingRequests ?? 0, options.guarded ? options.maxRequests : Infinity);
		this.#rangeWindow = options.guarded ? undefined : pkg.source.rangeWindow;
		this.visibility = new StreamVisibility(
			pkg.manifest.scene?.id,
			this.#rangeWindow?.foregroundMs ?? (this.#openingRequests ? 2000 : undefined),
		);
		this.#pool = pool;
		this.#handlers = handlers;
		this.options = options;
		this.#items = Array.from({ length: pkg.blobs.length });
		this.#readyFlags = new Uint8Array(pkg.blobs.length);
		this.#created = new Int32Array(pkg.blobs.length);
		this.#ranges = Array.from({ length: pkg.blobs.length });
		this.#archiveKeys = pkg.manifest.archives.map(({ name }) => pkg.source.archiveCacheKey?.(name) ?? null);
		if (this.#openingRequests && this.#rangeWindow && this.#archiveKeys.some((key) => key !== null)) {
			this.#blobCache = openBlobCache();
			void this.#blobCache.then(async (cache) => {
				const keys = await cache?.openingKeys?.();
				if (keys?.size && this.#openingRequests && !this.#destroyed) this.#openingKeys = keys;
			});
		}
		this.#coalescer = new BlobCoalescer(
			pkg.blobs.length,
			(blob) => pkg.blobs[blob].archive === CORE_ARCHIVE_INDEX ? null : this.#shardRange(blob),
			this.#archiveKeys.every((key, i) => i === CORE_ARCHIVE_INDEX || key !== null),
		);
	}

	// #region per-frame API

	/**
	 * whether nothing is queued, loading or waiting to upload, so another frame with the same view and the same
	 * {@link version} would change nothing
	 */
	get idle(): boolean {
		return !this.visibility.awaitingFeedback && !this.loading;
	}

	/** Excludes awaiting the first depth readback so an empty scene can settle. */
	get loading(): boolean {
		return (
			this.#queued.size !== 0 ||
			this.#queuedCore.size !== 0 ||
			this.#inFlight.size !== 0 ||
			this.#fetched.size !== 0 ||
			this.#working !== 0 ||
			this.#uploads.length !== 0
		);
	}

	/**
	 * give a validated point view its own short first round trip. a normal multi-range request may otherwise
	 * join the focal mesh to 2 MB of background detail. all reads still use ordinary residency and caching.
	 *
	 * @param ids ordered first-view members for this package generation
	 * @param textures check hardware support before requesting any colour mips
	 */
	startView(ids: readonly number[], textures: Pick<TextureStore, 'canPrime'>, areaJump = false): void {
		if ((!areaJump && this.#frame !== 0) || ids.length === 0 || !validFocus(ids, this.#package.blobs)) {
			return;
		}
		const blobs = new Set<number>();
		for (const id of ids) {
			const record = this.#package.blobs[id];
			// native BC blocks still need the texture store's device/format checks.
			if (record.kind === BlobKind.Texture && !textures.canPrime(id)) {
				continue;
			}
			blobs.add(id);
		}
		if (areaJump) this.#finishingFocus = undefined;
		this.#firstView = {
			blobs,
			nearby: new Map(),
			// Give the baked point a head start without blocking the surrounding
			// terrain for another round trip on a multiplexed connection.
			until: performance.now() + (this.#rangeWindow?.focusMs ?? (this.#openingRequests ? 240 : 700)),
			remaining: FOCUS_BYTES,
		};
	}

	/**
	 * the point bake sees opaque faces only. complete their multi-part objects using the actual camera's LOD
	 * and any nearby surfaces revealed by the first draw.
	 *
	 * @param blob missing mesh or cutout mask needed by a foreground instance
	 * @param pixels projected size of that instance
	 */
	completeForeground(blob: number, pixels: number): void {
		const focus = this.#firstView;
		if (!focus || focus.blobs.has(blob) || focus.blobs.size >= FOCUS_MEMBERS * 2) {
			return;
		}
		if (pixels > (focus.nearby.get(blob) ?? 0)) {
			focus.nearby.set(blob, pixels);
		}
	}

	/** Until its alpha arrives, a whole stand of overlapping grass cards draws as solid rectangles. */
	foregroundCutout(geometry: number, alpha: number | null, pixels: number): void {
		if (alpha === null || !this.#firstView?.blobs.has(geometry)) {
			return;
		}
		const entry = this.#package.textures.entry(alpha);
		if (entry?.status === 'ready' && entry.pieces.length > 0) {
			this.completeForeground(entry.pieces[0].blob, pixels);
		}
	}

	/** @param frame the new frame number, larger than the last; call before the traversal */
	beginFrame(frame: number): void {
		this.#frame = frame;
		this.#lastSelection = performance.now();
		// Reuse the opening priority for a stationary telephoto view. Bound the
		// dependency chain even if a mesh stalls on a slow connection.
		this.#refocusing = !!this.#rangeWindow && !this.visibility.cruising &&
			this.#lastSelection - this.visibility.lastZoom < 6 * this.#rangeWindow.foregroundMs;
		if (this.visibility.cruising && this.#rangeWindow) {
			this.#firstView = null;
			this.#finishingFocus = undefined;
		}
		const focus = this.#firstView;
		if (focus) {
			let rank = 0;
			for (const id of focus.blobs) {
				this.want(id, FOCUS_PRIORITY - rank++);
			}
			if (this.#lastSelection >= focus.until) {
				// Open the queue to the rest of the scene, even if no
				// response has arrived yet. Until the instance lists load,
				// ordinary traversal cannot ask for these meshes and masks.
				if (this.#rangeWindow && this.#openingRequests) this.#finishingFocus = focus.blobs;
				this.#firstView = null;
			}
		} else if (this.#finishingFocus) {
			// Finish only work that actually started. Never requeue a
			// failed hint, pin a resident asset or change the byte budget.
			for (const id of this.#finishingFocus) {
				const state = this.#items[id]?.state;
				if (state === 'fetching' || state === 'fetched' || state === 'decoding' || state === 'uploading') {
					this.want(id, FOCUS_PRIORITY);
				} else {
					this.#finishingFocus.delete(id);
				}
			}
			if (!this.#finishingFocus.size) this.#finishingFocus = undefined;
		}
	}

	/**
	 * marks a blob as wanted this frame, queueing it if it isn't loaded. resident content that's wanted counts
	 * as used, so it stays resident even when a coarser stand-in is drawn this frame (a refinement still
	 * loading); evicting it would only refetch it, and the view would flicker between representations.
	 *
	 * @param blob blob index
	 * @param priority larger loads sooner (screen-space error, boosted near the focus)
	 * @returns the item if it's resident, else `null`
	 */
	want(blob: number, priority: number): ContentItem | null {
		const item = this.#item(blob);
		if (item.wantedFrame !== this.#frame) {
			item.wantedFrame = this.#frame;
			item.priority = priority;
		} else if (priority > item.priority) {
			item.priority = priority;
		}
		switch (item.state) {
			case 'idle': {
				this.#enqueue(item);
				return null;
			}
			case 'ready': {
				item.usedFrame = this.#frame;
				return item;
			}
			default: {
				return null;
			}
		}
	}

	/**
	 * marks a resident blob used this frame without wanting it.
	 *
	 * @param blob blob index
	 * @returns whether the blob is resident
	 */
	markUsed(blob: number): boolean {
		const item = this.#items[blob];
		if (item?.state !== 'ready') {
			return false;
		}
		item.usedFrame = this.#frame;
		return true;
	}

	/**
	 * @param blob blob index
	 * @returns whether the blob is resident (without marking it used)
	 */
	isReady(blob: number): boolean {
		return this.#readyFlags[blob] === 1;
	}

	/**
	 * pins blobs (the coarse layer) and queues them at top priority.
	 *
	 * @param blobs blob indices
	 */
	pin(blobs: Iterable<number>): void {
		for (const blob of blobs) {
			const item = this.#item(blob);
			item.pinned = true;
			this.#evictable.delete(item);
			this.#largeMips.delete(item);
			item.priority = Infinity;
			item.wantedFrame = Infinity;
			if (item.state === 'idle') {
				this.#enqueue(item);
			}
		}
	}

	// Leave headroom for a fast turn by retiring at most one large, cold
	// level per interval. Keep the entire texture if even its coarse part
	// was used recently, and never remove its tail or an intermediate mip.
	#trimCold(textures: Pick<TextureStore, 'coarseAnchor'>): void {
		if (this.#frame % TRIM_INTERVAL !== 0 || !this.visibility.cruising || this.#saturated ||
			this.stats.residentBytes < this.options.budgetBytes * 2 / 3) {
			return;
		}
		const cutoff = this.#frame - COLD_FRAMES;
		let best: ContentItem | null = null;
		for (const item of this.#largeMips) {
			if (item.usedFrame >= cutoff || (best && item.usedFrame >= best.usedFrame)) {
				continue;
			}
			const anchor = textures.coarseAnchor(item.blob);
			if (anchor !== null && (this.#items[anchor]?.usedFrame ?? Infinity) < cutoff) {
				best = item;
			}
		}
		if (best) {
			this.#release(best);
		}
	}

	/**
	 * after the traversal: drops stale requests, starts new ones, uploads decoded content within the frame's
	 * budget, and evicts down to the memory budget.
	 *
	 * @param textures checks the continuity of cold mip chains
	 */
	update(textures: Pick<TextureStore, 'coarseAnchor'>): void {
		if (this.#openingRequests && this.visibility.cruising) this.#finishOpening();
		if (this.#openingRequests && this.#rangeWindow && this.visibility.pending) {
			// Interiors often exhaust the first wave before reaching even one
			// full byte window. Only advance with little work still upstream.
			if (!this.#queued.size && this.stats.downloadedBytes >= 2 ** 21 && this.#fetching < 12 &&
				this.#decodingBytes < 2 ** 21 && this.#uploadingBytes < 2 ** 21 && this.#fetched.size < 12) {
				this.visibility.refineEarly(true);
			} else if (this.stats.downloadedBytes >= this.#rangeWindow.foreground && this.#deliveryRate >= 16 * 2 ** 20 &&
				this.#fetched.size < 64 && this.#uploadingBytes < this.options.uploadBytesPerFrame) {
				this.visibility.refineEarly(false);
			}
		}
		this.#cancelStale();
		if (this.#refill !== undefined) {
			clearTimeout(this.#refill);
			this.#refill = undefined;
		}
		this.#dispatch();
		this.#startDecodes();
		this.#upload();
		this.#trimCold(textures);
		this.#evict(this.options.budgetBytes);
		const stats = this.stats;
		stats.queued = this.#queued.size + this.#queuedCore.size;
		stats.uploading = this.#uploads.length;
		if (this.#openingRequests && this.idle) this.#finishOpening();
	}

	#finishOpening(): void {
		this.#openingRequests = 0;
		this.#openingKeys = undefined;
		this.#package.source.releasePreload?.();
	}

	/**
	 * drops a resident blob that turned out to be unusable (a texture piece whose coarser piece was evicted),
	 * so it's fetched again when wanted
	 *
	 * @param blob blob index
	 */
	discard(blob: number): void {
		const item = this.#items[blob];
		if (item?.state === 'ready') {
			this.#release(item);
		}
	}

	/**
	 * whether the budget is full of content in use, so unpinned fetches and uploads are paused until something
	 * falls out of use
	 */
	get saturated(): boolean {
		return this.#saturated;
	}

	/**
	 * sums the resident blobs used this frame, pinned ones included; walks every evictable item
	 *
	 * @param kind the residency kind to sum separately
	 * @returns bytes used in all, and of `kind`
	 */
	usedBytes(kind: Resident['kind']): { all: number; kind: number } {
		const used = { all: this.stats.pinnedBytes, kind: 0 };
		for (const item of this.#evictable) {
			const resident = item.resident;
			if (item.usedFrame !== this.#frame || resident === null) {
				continue;
			}
			used.all += resident.bytes;
			if (resident.kind === kind) {
				used.kind += resident.bytes;
			}
		}
		return used;
	}

	/**
	 * sums every resident blob, for inspection; walks every item, so don't call it per frame
	 *
	 * @returns {@link StreamStats.residentBytes} split by residency kind
	 */
	residentByKind(): Partial<Record<Resident['kind'], number>> {
		const bytes: Partial<Record<Resident['kind'], number>> = {};
		for (const item of this.#items) {
			const resident = item?.resident;
			if (resident != null) {
				bytes[resident.kind] = (bytes[resident.kind] ?? 0) + resident.bytes;
			}
		}
		return bytes;
	}

	/**
	 * @param blob blob index
	 * @returns the item, if it was ever requested
	 */
	get(blob: number): ContentItem | undefined {
		return this.#items[blob];
	}

	/** aborts requests, cancels queued decodes and frees all GPU content */
	destroy(): void {
		this.#destroyed = true;
		if (this.#openingRequests) this.#finishOpening();
		clearTimeout(this.#refill);
		for (const request of this.#inFlight) {
			request.abort.abort();
		}
		this.#decodes.abort();
		for (const fetched of this.#fetched.values()) {
			this.#pool.release(fetched.bytes);
		}
		this.#fetched.clear();
		this.#fetchedBytes = 0;
		this.#uploads.length = 0;
		this.#uploadingBytes = 0;
		for (const item of this.#items) {
			if (item !== undefined && item.resident !== null) {
				releaseResident(this.#handlers, item.resident.kind, item.blob, item.resident);
				item.resident = null;
			}
		}
		this.#items = [];
		this.#ranges = [];
		this.#evictable.clear();
		this.#largeMips.clear();
	}

	// #endregion

	// #region internals

	#item(blob: number): ContentItem {
		let item = this.#items[blob];
		if (item === undefined) {
			const record = this.#package.blobs[blob];
			item = {
				blob,
				kind: record.kind,
				coarseTexture: record.kind === BlobKind.Texture &&
					record.rawLength <= COARSE_TEXTURE_MAX_BYTES * (record.codec === BlobCodec.Avif ? 4 : 1),
				archive: record.archive,
				state: 'idle',
				pinned: false,
				priority: 0,
				wantedFrame: -1,
				usedFrame: -1,
				readFailures: 0,
				decoded: null,
				uploadBytes: record.rawLength,
				resident: null,
			};
			this.#items[blob] = item;
			this.#created[blob] = this.#createdCount++;
		}
		return item;
	}

	#enqueue(item: ContentItem): void {
		if (item.archive === CORE_ARCHIVE_INDEX) {
			item.state = 'queued';
			this.#queuedCore.add(item);
		} else if (!this.stats.packageChanged) {
			// once the shards changed, their blobs stay idle so the stream can settle
			item.state = 'queued';
			item.queuedAt = this.#rangeWindow && this.visibility.flyby ? performance.now() : undefined;
			this.#queued.add(item);
		}
	}

	/** returns queued items to idle: those not wanted this frame, or every unpinned one */
	#dequeue(queue: Set<ContentItem>, options: { unpinned: boolean }): void {
		for (const item of queue) {
			if (!item.pinned && (options.unpinned || item.wantedFrame < this.#frame)) {
				item.state = 'idle';
				queue.delete(item);
			}
		}
	}

	#cancelStale(): void {
		this.#dequeue(this.#queued, { unpinned: false });
		this.#dequeue(this.#queuedCore, { unpinned: false });
		// Readback at an occluder edge can oscillate. Allow a small retry
		// to survive a slow round trip while the camera remains stationary.
		for (const request of this.#inFlight) {
			if (request.abort.signal.aborted) continue;
			// A static Wuling view can lose a large mip between two GPU readbacks.
			// In compact interiors a turn often brings the same surface back.
			// Use the decode deadline there. Outdoor travel still cancels promptly.
			const textureFrames = this.visibility.wuling && (!this.visibility.outdoor || !this.visibility.cruising) && request.bytes >= 512 * 1024
				? STALE_FRAMES : 10;
			// A short turn can hide a mesh until the next depth readback. Once
			// response headers arrive, let small batches finish instead of
			// throwing away their bodies and requesting them again on return.
			const progress = request.progress;
			const almostDone = progress && progress.received >= request.bytes * 0.7;
			const grace = progress?.responding && (request.bytes <= FOREGROUND_READ_BYTES || almostDone);
			const smallRetry = this.#rangeWindow && !this.visibility.cruising && request.bytes <= FOREGROUND_READ_BYTES;
			const meshFrames = request.retry ? (smallRetry ? STALE_FRAMES : 10) : grace ? 5 : 2;
			const detailFrames = almostDone ? Math.max(15, textureFrames) : textureFrames;
			if (
				request.items.every((item) => !item.pinned &&
					item.wantedFrame < this.#frame - (item.kind === BlobKind.Texture ? detailFrames : meshFrames))
			) {
				for (const item of request.items) {
					if (
						item.kind === BlobKind.Geometry ||
						item.kind === BlobKind.TerrainSplat ||
						item.kind === BlobKind.Irradiance
					) {
						item.cancelledFrame = this.#frame;
					}
				}
				if (this.visibility.flyby && request.bytes >= CANCEL_BACKOFF_BYTES) {
					this.#recoveringUntil = performance.now() + TURN_RECOVERY_MS;
				}
				request.abort.abort();
			}
		}
	}

	/**
	 * Admit small foreground reads in parallel first. During refinement allow
	 * roughly a second of observed network delivery, bounded to avoid queueing
	 * large textures far ahead of the camera. Cache hits do not earn credit.
	 */
	#readWindow(): number {
		const window = this.#rangeWindow;
		// Target 0.8 s of measured delivery while the lens settles. Leave room
		// for a large mesh, and keep the usual detail window on fast links.
		if (this.#refocusing && window && this.#deliveryRate) {
			return Math.min(window.detail, Math.max(window.foreground / 3, this.#deliveryRate * 0.8));
		}
		if (this.visibility.pending) {
			if (!window) return REQUEST_BYTES * (this.#openingRequests ? 2 : 1);
			// Fill the first wave immediately. After a delivery sample, avoid
			// queueing a full window of meshes ahead of late visible surfaces
			// when that window would take seconds to drain.
			if (!this.#openingRequests || !this.#deliveryRate) return window.foreground;
			// A fast first response may outrun the small foreground window.
			// Borrow detail capacity only while workers and uploads have slack.
			if (this.#deliveryRate > window.foreground * 4 && this.#pool.free > 0 &&
				this.#fetched.size < 32 && this.#decodingBytes + this.#uploadingBytes < DECODED_BACKLOG_BYTES / 2) {
				return Math.min(window.detail, this.#deliveryRate / 4);
			}
			return Math.min(window.foreground, Math.max(window.foreground / 4, this.#deliveryRate * 0.55));
		}
		const minimum = window?.detail ?? REQUEST_BYTES * 3;
		if (!this.#openingRequests) return minimum;
		const seconds = Math.max(1, (performance.now() - this.#openedAt) / 1000);
		const sustained = this.stats.downloadedBytes / seconds;
		// Multiple multipart reads can finish in the same callback burst.
		// Allow a faster link to ramp up without committing several seconds
		// of fine textures on evidence from a single delivery sample.
		const recent = window ? Math.min(sustained * 2, this.#deliveryRate * 0.9) : this.#deliveryRate * 0.9;
		const target = Math.max(1.3 * sustained, recent);
		const ceiling = window?.burst ?? this.#openingRequests * 384 * 1024;
		// A slow opening still needs room for one large texture and its
		// neighbours. After first idle, return to the ordinary detail budget.
		const floor = window && this.#deliveryRate > 0 && sustained < 18 * 2 ** 20
			? Math.min(minimum, 8 * 2 ** 20) : minimum;
		const capacity = Math.max(floor, Math.min(ceiling, target));
		// A busy first view discovers its visible surfaces in successive waves.
		// On a slow link keep the next wave within a second of delivery, then
		// grow with the bytes consumed. Sparse queues and fast links keep the
		// full window, as does the first read before there is a rate sample.
		if (window && this.#deliveryRate > 0 && this.#deliveryRate < floor &&
			sustained < floor && this.#queued.size >= REQUEST_RANGES) {
			const warming = Math.max(window.foreground / 4, sustained, this.stats.downloadedBytes / 2);
			return Math.min(capacity, warming);
		}
		return capacity;
	}

	/**
	 * Responses arrive in bursts between animation frames. Refill a freed
	 * window once for that burst, without running another traversal or
	 * uploading anything. A hidden tab or a slow GPU stops earning refills.
	 */
	#scheduleRefill(): void {
		if (this.#refill !== undefined || !this.#rangeWindow || this.#destroyed ||
			this.#queued.size === 0 || this.#saturated || this.stats.packageChanged) return;
		this.#refill = setTimeout(() => {
			this.#refill = undefined;
			if (!this.#destroyed && !this.#saturated && !this.stats.packageChanged &&
				this.#queued.size && performance.now() - this.#lastSelection < 36) this.#dispatch();
		}, 3);
	}

	#dispatch(): void {
		const focus = this.#firstView;
		// Rank the whole view once the initial rows can compete together. Otherwise
		// the fastest shard can spend the entire budget before a nearer wall arrives.
		// beginFrame releases the queue at the deadline even if a read stalls.
		if (
			focus &&
			!focus.blobs.values().some((id) => {
				const state = this.#items[id]?.state;
				return state !== 'ready' && state !== 'failed';
			})
		) {
			const before = focus.blobs.size;
			const table = this.#package.blobs;
			// Cutout masks resolve opaque cards already on screen. Then fill
			// missing mesh parts in projected size order, with stable ties.
			const nearby = Array.from(focus.nearby).toSorted(
				([i, a], [j, b]) =>
					Number(table[j].kind === BlobKind.Texture) - Number(table[i].kind === BlobKind.Texture) ||
					b - a ||
					i - j,
			);
			for (const [id] of nearby) {
				if (focus.blobs.size >= FOCUS_MEMBERS * 2) {
					break;
				}
				const size = table[id].length;
				if (this.#items[id]?.state === 'queued' && size <= focus.remaining) {
					focus.remaining -= size;
					this.want(id, FOCUS_PRIORITY - focus.blobs.size);
					focus.blobs.add(id);
				}
			}
			focus.nearby.clear();
			if (focus.blobs.size === before) {
				this.#firstView = null;
			}
		}
		if (this.stats.packageChanged) {
			// every shard read would hit the wrong bytes; resident content stays drawn
			for (const item of this.#queued) {
				item.state = 'idle';
			}
			this.#queued.clear();
		}
		if (this.#saturated) {
			this.#dequeue(this.#queued, { unpinned: true });
			this.#dequeue(this.#queuedCore, { unpinned: true });
		}
		for (const item of this.#queuedCore) {
			this.#decodeCore(item);
		}
		this.#queuedCore.clear();
		const cruise = !this.options.guarded && this.visibility.cruising ? this.#package.source.cruise : undefined;
		const maxRequests = this.#openingRequests || (cruise?.requests ?? this.options.maxRequests);
		// Decode and GPU upload budgets remain independent of network response slots.
		const backlog = Math.min(768, Math.max(MAX_UNDECODED, 8 * this.#openingRequests));
		if (
			this.#queued.size === 0 ||
			this.#inFlight.size >= maxRequests ||
			this.#fetched.size + this.#fetching >= backlog
		) {
			return;
		}

		const travelBytes = cruise && this.#rangeWindow && performance.now() < this.#recoveringUntil
			? cruise.bytes / 2 : cruise?.bytes ?? REQUEST_BYTES;
		const spare = cruise && this.#rangeWindow && performance.now() >= this.#recoveringUntil &&
			this.#lastSelection - this.#recentAt < 500 && this.#lastSelection - this.visibility.lastPan > 300 && this.#fetched.size < 64 &&
			this.#uploadingBytes < this.options.uploadBytesPerFrame;
		const windowBytes = this.visibility.cruising
			? spare ? Math.min(2 * travelBytes, Math.max(travelBytes, this.#deliveryRate * 0.23)) : travelBytes
			: this.#readWindow();
		// Fetched compressed data is additional to decoded GPU work. A thread
		// waiting to upload cannot absorb an unlimited queue of HTTP responses.
		if (this.#rangeWindow && this.#fetchedBytes > Math.max(windowBytes, 8 * 2 ** 20)) return;
		// Leave room for small reads behind a large panorama. Avoid rebuilding
		// the priority heap and resolving ranges while the window is full.
		let reading = 0;
		let credit = 0;
		// A wheel gesture can enqueue the full detail window for an intermediate
		// lens before the new instance lists have revealed any meshes. Keep the
		// old imagery resident and give the next visible layers a head start.
		this.#holdFine = this.#refocusing && this.#lastSelection - this.visibility.lastZoom < ZOOM_SETTLE_MS;
		// On a slow link with several active reads the smaller opening
		// window is already full. Spend whole completions on grouped
		// refinements instead of issuing a new range for every packet.
		const batchOpening = this.#rangeWindow && this.#openingRequests &&
			windowBytes < this.#rangeWindow.detail && !this.visibility.pending &&
			!this.#refocusing && this.#inFlight.size >= 4;
		const room = windowBytes - 2 * FOREGROUND_READ_BYTES;
		for (const request of this.#inFlight) {
			if (this.#refocusing && !this.#holdFine && request.items.some(item =>
				item.kind === BlobKind.Geometry || item.kind === BlobKind.Instances)) this.#holdFine = true;
			const charge = Math.min(request.bytes, room);
			reading += charge;
			// Verified prefixes and received chunks don't occupy bandwidth.
			// Keep a charge for every unfinished response and cap the sum of
			// those discounts so slow decodes cannot create a second window.
			if (!batchOpening && request.progress) {
				const left = Math.max(0, request.bytes - request.progress.received);
				credit += Math.min(charge * 0.5, Math.max(0, charge - left));
			}
		}
		if (this.#rangeWindow && this.#fetched.size < 64 && this.#uploadingBytes < this.options.uploadBytesPerFrame) {
			reading -= Math.min(credit, windowBytes * 0.33, 4 * 2 ** 20, Math.max(0, this.#rangeWindow.burst - windowBytes));
		}
		if (reading >= windowBytes) return;

		const n = this.#queued.size;
		// Rebuilding a busy queue for every freed packet fragments one
		// multipart read into many tiny requests. Accumulate enough room
		// for a larger batch while refining the first view. Keep sparse
		// queues, stalled links and camera changes responsive.
		if (this.#rangeWindow && n >= 20 && this.#inFlight.size >= 4 &&
			this.#lastSelection - this.#recentAt < 250) {
			const refill = batchOpening
				? Math.min(windowBytes / 5, REQUEST_BYTES)
				: Math.min(windowBytes / 8, REQUEST_BYTES / 2);
			if (windowBytes - reading < refill) return;
		}
		if (this.#queuedPriorities.length < n) {
			this.#queuedPriorities = new Float64Array(Math.max(n, this.#queuedPriorities.length * 2));
		}
		const blobs = this.#queuedBlobs;
		const priorities = this.#queuedPriorities;
		blobs.length = 0;
		this.#dispatchTime = this.visibility.flyby ? performance.now() : Infinity;
		for (const item of this.#queued) {
			if (!this.#isQueued(item.blob)) {
				continue;
			}
			priorities[blobs.length] = this.#openingRequests || this.#refocusing ? openingPriority(item) : item.priority;
			blobs.push(item.blob);
		}
		if (blobs.length === 0) {
			return;
		}
		const slots = maxRequests - this.#inFlight.size;
		// Let neighbouring cell misses share a CORS preflight. Only widen
		// multipart lists with a full MiB per foreground batch. The smaller
		// touch window benefits more from independently completing reads.
		const wide = this.#openingRequests && this.#rangeWindow && this.#rangeWindow.batch >= 2 ** 20;
		const maxRanges = wide ? REQUEST_RANGES * 2 : REQUEST_RANGES;
		const reads = this.#coalescer.reads(blobs, priorities, this.#isQueued, slots * maxRanges);
		// the reads come most wanted first. each joins the request open on its archive, or opens one while a
		// slot is free; one that fits neither stays queued
		const requestLimit = this.visibility.cruising || this.#holdFine ? FOREGROUND_READ_BYTES :
			this.visibility.pending || this.#refocusing ? this.#rangeWindow?.batch ?? FOREGROUND_READ_BYTES : REQUEST_BYTES;
		const open = new Map<number, RangeRequest>();
		const requests: RangeRequest[] = [];
		let undecoded = this.#fetched.size + this.#fetching;
		for (const read of reads) {
			if (undecoded >= backlog || reading >= windowBytes) {
				break;
			}
			const shard = this.#shardRange(read.members[0]);
			const bytes = read.end - read.start;
			// Tiny refills can starve a prominent texture even after every
			// smaller mip is visible. During stationary refinement let one
			// high-priority read straddle the window, within the burst budget.
			// The next iteration stops until the window has drained.
			if (reading && reading + bytes > windowBytes) {
				const first = this.#item(read.members[0]);
				if (this.visibility.cruising) continue;
				const foreground = first.kind === BlobKind.Geometry && first.priority >= 512 && bytes <= REQUEST_BYTES;
				const detail = this.#rangeWindow && this.#openingRequests && !this.visibility.pending && !this.#refocusing &&
					first.kind === BlobKind.Texture && first.priority >= 1024 && bytes > REQUEST_BYTES / 2 &&
					bytes <= windowBytes / 2 && reading + bytes <= this.#rangeWindow.burst;
				if (!foreground && !detail) continue;
			}
			// A single network miss would delay decoding every cached neighbour
			// in its batch. Separate the two without changing priority or limits.
			// Treat hints only as grouping advice: #read validates every member.
			const cached = this.#openingKeys && shard.cacheKey !== null &&
				this.#openingKeys.has(rangeKey(shard.cacheKey, shard.archiveSize, read.start, bytes));
			const lane = cached ? -1 - shard.archive : shard.archive;
			let request = open.get(lane);
			if (
				request === undefined ||
				request.reads.length >= maxRanges ||
				request.bytes + bytes > requestLimit
			) {
				if (requests.length >= slots) {
					continue;
				}
				request = { shard, reads: [], bytes: 0 };
				open.set(lane, request);
				requests.push(request);
			}
			const members: ContentItem[] = [];
			for (const blob of read.members) {
				const item = this.#item(blob);
				item.state = 'fetching';
				this.#queued.delete(item);
				members.push(item);
			}
			request.reads.push({ start: read.start, end: read.end, members });
			request.bytes += bytes;
			reading += bytes;
			undecoded += members.length;
		}
		for (const request of requests) {
			this.#fetch(request);
		}
	}

	/** @returns a shard blob's byte range, made once */
	#shardRange(blob: number): ShardRange {
		let range = this.#ranges[blob];
		if (range === undefined) {
			const { archive, path, start, length, archiveSize } = this.#package.blobRange(blob);
			const cacheKey = this.#archiveKeys[archive];
			range = { archive, start, end: start + length, path, archiveSize, exact: cacheKey !== null, cacheKey };
			this.#ranges[blob] = range;
		}
		return range;
	}

	/** cache hits use decode slots like network reads but do not count as downloads */
	async #read(
		shard: ShardRange,
		ranges: ByteRange[],
		signal: AbortSignal,
	): Promise<Uint8Array<ArrayBuffer>[]> {
		const fetchRanges = async (missing: readonly ByteRange[]): Promise<Uint8Array<ArrayBuffer>[]> => {
			signal.throwIfAborted();
			this.stats.requests++;
			const parts = await this.#package.source.readRanges(shard.path, missing, signal);
			// Initial setup and the first round trip say little about the
			// available throughput. Start the sample at the first response.
			const now = performance.now();
			if (this.#rangeWindow && !this.stats.downloadedBytes) this.#recentAt = now;
			for (const bytes of parts) {
				this.stats.downloadedBytes += bytes.byteLength;
				this.#recentBytes += bytes.byteLength;
			}
			const elapsed = now - this.#recentAt;
			if (elapsed >= 125) {
				const rate = this.#recentBytes * 1000 / elapsed;
				this.#deliveryRate = elapsed > 1000 ? rate : Math.max(this.#deliveryRate * 0.8, rate);
				this.#recentBytes = 0;
				this.#recentAt = now;
			}
			return parts;
		};
		if (shard.cacheKey !== null) {
			this.#blobCache ??= openBlobCache();
			const cache = await this.#blobCache;
			if (cache !== null) {
				this.#cacheAvailable = true;
				return readBlobRanges({ cache, archive: shard.cacheKey, ranges, signal, fetchRanges });
			}
		}
		return fetchRanges(ranges);
	}

	/** reads an archive's ranges in one request */
	#fetch({ shard, reads, bytes: requested }: RangeRequest): void {
		// a multi-range request lists its ranges in file order
		reads.sort((a, b) => a.start - b.start);
		const members = reads.flatMap((read) => read.members);
		const retry = members.some(item =>
			item.cancelledFrame !== undefined && this.#frame - item.cancelledFrame <= STALE_FRAMES);
		const progress = this.#rangeWindow ? { responding: false, received: 0 } : undefined;
		const request = { items: members, bytes: requested, abort: new AbortController(), retry, progress };
		this.#inFlight.add(request);
		this.stats.requestsInFlight = this.#inFlight.size;
		this.#fetching += members.length;
		this.#read(
			shard,
			reads.map(({ start, end, members: part }) => ({
				offset: start,
				length: end - start,
				fileSize: shard.archiveSize,
				progress,
				content: part.map((item) => {
					const range = this.#shardRange(item.blob);
					return { kind: RESIDENT_KINDS[item.kind] ?? 'other', bytes: range.end - range.start };
				}),
			})),
			request.abort.signal,
		)
			.then((parts) => {
				for (const [i, bytes] of parts.entries()) {
					const received = reads[i].members.filter((item) => item.state === 'fetching');
					if (received.length === 0) {
						continue;
					}
					// each range goes to one worker whole, which decodes each member from it
					const shared = new SharedBytes(bytes.buffer, received.length);
					for (const item of received) {
						const member = this.#shardRange(item.blob);
						this.#received(item, {
							bytes: shared,
							offset: bytes.byteOffset + member.start - reads[i].start,
							length: member.end - member.start,
						});
					}
				}
				this.#startDecodes();
			})
			.catch((err: unknown) => {
				const aborted = request.abort.signal.aborted;
				const changed = err instanceof PackageChangedError;
				if (changed && !this.stats.packageChanged) {
					this.stats.packageChanged = true;
					console.warn(String(err));
				}
				for (const item of members) {
					if (item.state !== 'fetching') {
						continue;
					}
					if (aborted || changed) {
						item.state = 'idle';
					} else if (++item.readFailures < MAX_READ_FAILURES) {
						// wanted again, it's read again
						item.state = 'idle';
					} else {
						this.#fail(item, err);
					}
				}
			})
			.finally(() => {
				this.#inFlight.delete(request);
				// A cancelled final read can leave the stream idle. No further
				// traversal is guaranteed to refresh the HUD's request count.
				this.stats.requestsInFlight = this.#inFlight.size;
				this.#fetching -= members.length;
				if (!request.abort.signal.aborted) this.#scheduleRefill();
			});
	}

	#decodeCore(item: ContentItem): void {
		item.state = 'fetching';
		this.#working++;
		this.#package
			.readCoreBlob(item.blob)
			.then((data) => {
				this.#received(item, { bytes: new SharedBytes(data, 1), offset: 0, length: data.byteLength });
				this.#startDecodes();
			})
			.catch((err: unknown) => this.#fail(item, err))
			.finally(() => this.#working--);
	}

	/** keeps a fetched blob's stored bytes until a decode slot frees */
	#received(item: ContentItem, fetched: FetchedBytes): void {
		if (this.#destroyed) {
			// never posted, so no worker holds the bytes
			return;
		}
		item.state = 'fetched';
		this.#fetched.set(item, fetched);
		this.#fetchedBytes += fetched.length;
		this.stats.decoding++;
	}

	/** Never fill the GPU with detail for the previous direction after a fast pan. */
	#obsolete(item: ContentItem): boolean {
		if (item.pinned) return false;
		const turned = this.visibility.flyby && this.#lastSelection - this.visibility.lastPan < 650;
		const transient = turned && (item.kind === BlobKind.Geometry ||
			(item.kind === BlobKind.Texture && !item.coarseTexture));
		return this.#saturated || item.wantedFrame < this.#frame - (transient ? 8 : STALE_FRAMES);
	}

	/** hands fetched blobs to the free decode slots, most wanted first, dropping the ones nobody wants any more */
	#startDecodes(): void {
		const fetched = this.#fetched;
		if (fetched.size === 0 || this.#pool.free <= 0) {
			return;
		}
		// decoded blobs wait for the frames' upload budget; past the backlog the workers would only fill memory
		if (this.#uploadingBytes + this.#decodingBytes >= DECODED_BACKLOG_BYTES) {
			return;
		}
		const ready = this.#decodeQueue;
		ready.length = 0;
		for (const [item, bytes] of fetched) {
			// while saturated, unpinned content would only be dropped once decoded
			if (this.#obsolete(item)) {
				this.#pool.release(bytes.bytes);
				fetched.delete(item);
				this.#fetchedBytes -= bytes.length;
				item.state = 'idle';
				this.stats.decoding--;
			} else {
				ready.push(item);
			}
		}
		if (ready.length === 0) {
			return;
		}
		if (ready.length > 1) {
			const opening = (this.#openingRequests || this.#refocusing) && this.#rangeWindow;
			ready.sort((a, b) => opening ? openingPriority(b) - openingPriority(a) : b.priority - a.priority);
		}
		this.#pool.batch(() => {
			for (let i = 0; i < ready.length; i++) {
				if (this.#pool.free <= 0 || this.#uploadingBytes + this.#decodingBytes >= DECODED_BACKLOG_BYTES) {
					break;
				}
				const item = ready[i];
				const data = fetched.get(item);
				if (data === undefined) {
					continue;
				}
				fetched.delete(item);
				this.#fetchedBytes -= data.length;
				this.stats.decoding--;
				this.#decode(item, data);
			}
		});
		// A download can be waiting on the compressed backlog even though
		// there are no outstanding HTTP completions to wake the scheduler.
		if (this.#queued.size && !this.#saturated) this.#scheduleRefill();
		ready.length = 0;
	}

	#decode(item: ContentItem, fetched: FetchedBytes): void {
		if (this.#destroyed) {
			this.#pool.release(fetched.bytes);
			return;
		}
		const record = this.#package.blobs[item.blob];
		const kind = RESIDENT_KINDS[record.kind];
		if (kind === null) {
			this.#pool.release(fetched.bytes);
			this.#fail(item, new Error(`blob kind ${record.kind} isn't supported yet`));
			return;
		}
		const stored = { ...fetched, codec: record.codec, rawLength: record.rawLength };
		const request = decodeJob(this.#handlers, kind, item.blob, stored);
		const bytes = decodeBytes(request);
		item.uploadBytes = bytes;
		const job = this.#pool.run(request, this.#decodes.signal);
		item.state = 'decoding';
		this.#working++;
		this.#decodingBytes += bytes;
		this.stats.decoding++;
		job
			.then((decoded) => {
				if (item.state !== 'decoding' || this.#destroyed) {
					return;
				}
				item.decoded = decoded;
				item.state = 'uploading';
				this.#uploads.push(item);
				this.#uploadingBytes += bytes;
			})
			.catch((err: unknown) => {
				// the decodes still queued when the stream was destroyed are cancelled
				if (this.#destroyed) return;
				if (err instanceof DecoderLost) {
					// Each lost worker is permanently retired. Re-read only inputs
					// that are still wanted, using the ordinary cache and byte limits.
					item.state = 'idle';
					if (!this.#obsolete(item)) this.#enqueue(item);
				} else {
					this.#fail(item, err);
				}
			})
			.finally(() => {
				this.#working--;
				this.#decodingBytes -= bytes;
				this.stats.decoding--;
				// One worker response can release many slots. Order the waiting
				// jobs once after all completions in this turn have been applied.
				if (this.#fetched.size && !this.#decodesPending && !this.#destroyed) {
					this.#decodesPending = true;
					queueMicrotask(() => {
						this.#decodesPending = false;
						if (!this.#destroyed) this.#startDecodes();
					});
				}
			});
	}

	#fail(item: ContentItem, err: unknown): void {
		item.state = 'failed';
		item.decoded = null;
		this.stats.failed++;
		console.warn(`blob ${item.blob}:`, err);
	}

	#upload(): void {
		const uploads = this.#uploads;
		if (uploads.length === 0) {
			return;
		}
		// Preserve coverage order all the way to the GPU when fine
		// textures and the next terrain or instance packet finish together.
		const opening = this.#rangeWindow && (this.#openingRequests || this.#refocusing);
		uploads.sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
			(opening ? openingPriority(b) - openingPriority(a) : b.priority - a.priority));
		const deferred = this.#deferred;
		// On a fast turn, selection may have already used most of the
		// CPU time available before draw preparation. Share that part of
		// the frame with uploads. Keep at least one upload moving and
		// leave the network and the decode workers running independently.
		const now = performance.now();
		const allowance = this.#rangeWindow && this.visibility.cruising
			? Math.max(0.5, Math.min(UPLOAD_MS, 10 - (now - this.#lastSelection)))
			: UPLOAD_MS;
		const deadline = now + allowance;
		let uploaded = 0;
		let next = 0;
		for (; next < uploads.length && uploaded < this.options.uploadBytesPerFrame; next++) {
			const item = uploads[next];
			// pinned uploads sort first and aren't timed
			if ((!item.pinned || this.options.guarded) && uploaded > 0 && performance.now() > deadline) {
				break;
			}
			const decoded = item.decoded;
			if (decoded === null) {
				this.#uploadingBytes -= item.uploadBytes;
				continue;
			}
			// content nobody wants any more isn't worth the space, nor is anything unpinned while saturated
			if (this.#obsolete(item)) {
				item.decoded = null;
				item.state = 'idle';
				this.#uploadingBytes -= item.uploadBytes;
				continue;
			}
			let resident = this.#tryUpload(item, decoded);
			if (resident === null && this.#evictForSpace(item)) {
				resident = this.#tryUpload(item, decoded);
			}
			if (resident === null) {
				deferred.push(item);
				continue;
			}
			item.decoded = null;
			this.#uploadingBytes -= item.uploadBytes;
			item.resident = resident;
			item.state = 'ready';
			this.#readyFlags[item.blob] = 1;
			// fresh content counts as used, so the budget pass can't evict it before its first draw
			item.usedFrame = this.#frame;
			if (!item.pinned) {
				this.#evictable.add(item);
				if (item.kind === BlobKind.Texture && resident.bytes >= LARGE_MIP_BYTES &&
					this.#cacheAvailable && this.#archiveKeys[item.archive] !== null) {
					this.#largeMips.add(item);
				}
			}
			this.#count(item, resident.bytes);
			uploaded += resident.bytes;
			this.version++;
		}
		// the ones not reached, then the deferred ones
		uploads.copyWithin(0, next);
		uploads.length -= next;
		for (const item of deferred) {
			uploads.push(item);
		}
		deferred.length = 0;
	}

	#tryUpload(item: ContentItem, decoded: Decoded): Resident | null {
		return uploadResident(this.#handlers, decoded.kind, item.blob, decoded, { pinned: item.pinned });
	}

	/** adds `bytes` to the resident counters */
	#count(item: ContentItem, bytes: number): void {
		this.stats.residentBytes += bytes;
		if (item.pinned) {
			this.stats.pinnedBytes += bytes;
		}
	}

	/** evicts unpinned content of the same kind not used this frame, oldest first, to make room for `item` */
	#evictForSpace(item: ContentItem): boolean {
		const candidates = this.#evictCandidates;
		candidates.length = 0;
		for (const other of this.#evictable) {
			if (other.kind === item.kind && other.usedFrame < this.#frame) {
				candidates.push(other);
			}
		}
		if (candidates.length === 0) {
			return false;
		}
		const created = this.#created;
		candidates.sort((a, b) => a.usedFrame - b.usedFrame || created[a.blob] - created[b.blob]);
		const count = Math.min(candidates.length, 16);
		for (let i = 0; i < count; i++) {
			this.#release(candidates[i]);
		}
		candidates.length = 0;
		return true;
	}

	#evict(budget: number): void {
		if (this.stats.residentBytes <= budget) {
			this.#saturated = false;
			return;
		}
		const target = budget * EVICT_HEADROOM;
		const needed = this.stats.residentBytes - target;
		const candidates = this.#evictCandidates;
		candidates.length = 0;
		const cutoff = this.#frame - FAST_EVICT_AGE;
		let fineBytes = 0;
		// fast pass: stale fine textures have zero eviction bias and dominate resident bytes during flight
		for (const item of this.#evictable) {
			if (item.kind === BlobKind.Texture && item.usedFrame < cutoff) {
				const bytes = item.resident?.bytes ?? 0;
				if (!item.coarseTexture) {
					candidates.push(item);
					fineBytes += bytes;
				}
			}
		}
		if (fineBytes < needed) {
			candidates.length = 0;
			for (const item of this.#evictable) {
				if (item.usedFrame < this.#frame) candidates.push(item);
			}
		}
		orderForEviction(candidates, needed, this.#created);
		const deadline = performance.now() + EVICT_MS;
		for (let i = 0; i < candidates.length; i++) {
			if (this.stats.residentBytes <= target) {
				break;
			}
			if (i > 0 && (i & 15) === 0 && performance.now() > deadline) {
				break;
			}
			this.#release(candidates[i]);
		}
		candidates.length = 0;
		this.#saturated = this.stats.residentBytes > budget;
	}

	#release(item: ContentItem): void {
		const resident = item.resident;
		if (resident === null) {
			return;
		}
		releaseResident(this.#handlers, resident.kind, item.blob, resident);
		this.#count(item, -resident.bytes);
		this.#evictable.delete(item);
		this.#largeMips.delete(item);
		item.resident = null;
		item.state = 'idle';
		this.#readyFlags[item.blob] = 0;
		this.stats.evictions++;
		this.version++;
	}

	// #endregion
}
