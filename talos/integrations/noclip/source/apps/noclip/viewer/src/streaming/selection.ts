import { TERRAIN_PAGE_SAMPLES } from '@endfield/noclip-format/terrain';
import type { ContentRef } from '@endfield/noclip-format/tree';
import type { Bounds } from '@endfield/noclip-format/values';

import { boxTouchesShadowLayers, boxTouchesSpheres } from '../render/meshes/instance-culling.ts';
import type { MipSteps } from '../render/textures/mip-feedback.ts';
import { type Camera, type Plane, boxInFrustum, distanceToBox } from '../scene/camera.ts';
import type { CasterVolume } from '../scene/shadow-volumes.ts';
import { type TileNode, type TileTree, isLeaf } from '../scene/tile-tree.ts';

import type { ContentItem, StreamManager } from './stream-manager.ts';

// #region types

/** what the traversal draws and refines (the viewer's options of the same names) */
export interface SelectionOptions {
	terrain: boolean;
	/** want terrain surface pages */
	terrainSurface: boolean;
	/** want terrain splat pages near the camera */
	terrainSplat: boolean;
	instances: boolean;
	/** refine leaves into their detail blocks, and draw conditional content */
	detail: boolean;
	/** draw the manifest's global refs */
	global: boolean;
	/** enabled HLOD tiers 0–2 */
	hlodTiers: readonly [boolean, boolean, boolean];
	/** detail and conditional content draw within this distance of the camera, m ({@link hlodRing}) */
	detailDistance: number;
	/** terrain sample spacing target, px */
	terrainPixels: number;
}

/** a resident surface page and the node it covers */
export interface SurfaceSource {
	item: ContentItem;
	node: TileNode;
}

/** a terrain patch: one page quadrant (or a whole page as four) */
export interface TerrainPatch {
	item: ContentItem;
	node: TileNode;
	/** terrain footprint, excluding meshes and particles overhanging the tile */
	bounds: Bounds;
	/** quadrant `dz·2 + dx`, or -1 for the whole page */
	quadrant: number;
	morphStart: number;
	morphEnd: number;
	/** the finest resident surface page at or above `node`, or `null` for stand-in colours */
	surface: SurfaceSource | null;
	/** the node's resident close-up splat page (leaves near the camera), or `null` */
	detail: ContentItem | null;
}

/** Leaf splat range at 1×. Scale the shader fade and the read distance together. */
export const DETAIL_DISTANCE = 160;

/** a range of rows of one resident instance block */
export interface InstanceRange {
	item: ContentItem;
	first: number;
	count: number;
	/**
	 * 8-bit transition fade code packed into the visible list's top byte (`list_fade` in frame-core.ts): `0` =
	 * opaque, `1..127` = fading in (`code / 128`), `129..255` = fading out (`(code - 128) / 128`)
	 */
	fade: number;
	/** Shared by an incoming range and the coverage drawn after it. */
	handoff?: FadeState;
}

/** Mesh selection visits the incoming ranges first, so a late draw keeps its cover opaque this frame. */
export function rangeFade(range: InstanceRange): number {
	return range.fade > 128 && range.handoff?.waiting ? 0 : range.fade;
}

/** the traversal's output, reused across frames */
export interface Selection {
	patches: TerrainPatch[];
	instances: InstanceRange[];
	/** nodes visited, for stats */
	visited: number;
	/** whether any HLOD/detail, conditional, or reached transition is still cross-fading */
	fading: boolean;
}

/** camera state for one traversal */
export interface SelectionView {
	camera: Camera;
	planes: Plane[];
	/** Main-pass terrain coverage. Absent in CPU-only selection. */
	terrainFeedback?: Pick<MipSteps, 'terrainVisible'> | null;
	/** While foreground meshes load, require positive terrain coverage before pinning layer textures. */
	foregroundPending?: boolean;
	/** Let an already visible partial refinement finish while stationary and still streaming. */
	retainForeground?: boolean;
	/** viewport pixel factor, see {@link Camera.pixelFactor} */
	pixelFactor: number;
	/** instance content in this volume is selected too, at off-screen priority; `null` for none */
	casters: CasterVolume | null;
	/** elapsed time since the previous traversal, s (`0` snaps transitions without fading) */
	dt: number;
}

// #endregion

/**
 * the game's HLOD0 and HLOD1 load radii on PC at its high scene detail (4000), m: a tier's clusters give way
 * to the next finer tier inside the finer tier's radius (`docs/game-data/world.md#streaming-layers`)
 */
const HLOD_RADII = [512, 1024] as const;

/**
 * @param tier the HLOD tier a node holds, or `null` for a node without HLOD
 * @param detailDistance the detail radius, m
 * @param leaf whether the node is a leaf, whose refinement is its detail
 * @returns how near the camera has to be for the node to refine, m
 */
export const hlodRing = (tier: number | null, detailDistance: number, leaf: boolean): number => {
	if (tier === null) {
		return leaf ? detailDistance : Infinity;
	}
	// tier t refines into tier t − 1, which shows within its own radius; tier 0 refines into detail
	return tier === 0
		? detailDistance
		: Math.max(HLOD_RADII[Math.min(tier, HLOD_RADII.length) - 1], detailDistance);
};

/**
 * a node refined or conditional tile shown last frame stays active until the camera is this far past its load
 * radius, m: the game runs its static unload pass only after the streaming centre moved 20 m
 * (`unloadDirtyDistance` in `docs/game-data/world.md#streaming-layers`), and without it a camera hovering at
 * a ring swaps and refetches every frame
 */
const UNREFINE_SLACK = 20;
/**
 * maximum per-side unload hysteresis of a dynamic `fb_main` reach rectangle, m: the game unloads a cell once
 * the centre leaves a square of side `min(3 · cell + 20, 3.2 · cell)` around the cell centre, which is
 * `min(10, 0.1 · cell)` m past each edge of its `3 · cell` load rectangle
 * (`docs/game-data/world.md#dynamic-load-grids`)
 */
const REACH_UNLOAD_MARGIN = 10;

/**
 * @param span width or depth of a load reach rectangle, m
 * @returns per-side unload hysteresis along that axis, m
 */
export const reachUnloadMargin = (span: number): number => Math.min(REACH_UNLOAD_MARGIN, span / 30);

/** duration of a dithered HLOD/detail, conditional, or dynamic-reach cross-fade, s */
const FADE_DURATION = 0.35;
/** camera move larger than this in one frame snaps active fades instead of dissolving stale content, m */
const JUMP_DISTANCE = 64;

/**
 * encodes fade-in progress in `(0, 1)` as `1..127` (`0` when fully opaque)
 *
 * @param progress transition progress in `[0, 1]`
 * @returns 8-bit fade code
 */
export const encodeFadeIn = (progress: number): number =>
	progress >= 1 ? 0 : Math.max(1, Math.min(127, Math.round(progress * 128)));

/**
 * encodes fade-out opacity in `(0, 1)` as `129..255` (`0` when fully opaque); exact pixel-mask complement of
 * {@link encodeFadeIn} so cross-fading HLOD and detail leave no holes
 *
 * @param opacity remaining opacity in `[0, 1]`
 * @returns 8-bit fade code
 */
export const encodeFadeOut = (opacity: number): number => {
	if (opacity >= 1) {
		return 0;
	}
	const complement = 128 - Math.max(1, Math.min(127, Math.round((1 - opacity) * 128)));
	return 128 + complement;
};

/** an active cross-fade transition */
interface FadeState {
	/** `true` when fading in (or HLOD → detail), `false` when fading out (or detail → HLOD) */
	toShown: boolean;
	/** progress in `(0, 1)` */
	progress: number;
	/** The incoming instance list was ready but still lacked a visible mesh or cutout. */
	waiting?: boolean;
}

/** advances every active transition by `step`, dropping finished ones */
const advanceFades = (fades: Map<number, FadeState>, step: number): void => {
	for (const [key, state] of fades) {
		if (state.waiting) {
			// Freeze rather than restarting a partially visible incoming model.
			state.waiting = false;
			continue;
		}
		state.progress += step;
		if (state.progress >= 1) {
			fades.delete(key);
		}
	}
};
/** start morphing at this fraction of a level's range */
const MORPH_START = 0.7;
/** priority multiplier for content in the focused area */
const FOCUS_BOOST = 8;
/**
 * content within this distance of the camera, m, outranks the focused area's: what's around the camera loads
 * first
 */
const NEAR_DISTANCE = 256;
/** priority multiplier for content within {@link NEAR_DISTANCE}, in place of {@link FOCUS_BOOST} */
const NEAR_BOOST = FOCUS_BOOST * 8;
/** priority multiplier for content outside the frustum (prefetch around the camera) */
const OFFSCREEN_PRIORITY = 0.1;

/**
 * updates an active fade entry (reversing if direction flipped, or starting a fade in/out when eligible) and
 * returns the encoded 8-bit fade code (`0` = opaque, `-1` = hidden and not fading)
 */
const stepFade = (
	fades: Map<number, FadeState>,
	key: number,
	shown: boolean,
	wasShown: boolean,
	canStartIn: boolean,
	canStartOut: boolean,
	jumped: boolean,
	fadeStep: number,
): number => {
	let state = fades.size > 0 ? fades.get(key) : undefined;
	if (shown) {
		if (state !== undefined && !state.toShown) {
			state.toShown = true;
			state.progress = Math.max(fadeStep, 1 - state.progress);
		} else if (state === undefined && !jumped && !wasShown && canStartIn) {
			if (fadeStep < 1) {
				state = { toShown: true, progress: fadeStep };
				fades.set(key, state);
			}
		}
	} else if (state === undefined) {
		if (!jumped && wasShown && canStartOut && fadeStep < 1) {
			state = { toShown: false, progress: fadeStep };
			fades.set(key, state);
		} else {
			return -1;
		}
	}
	if (state === undefined) {
		return 0;
	}
	return state.toShown ? encodeFadeIn(state.progress) : encodeFadeOut(1 - state.progress);
};

/** the traversal for one package */
export class Selector {
	readonly selection: Selection;
	#tree: TileTree;
	#stream: Pick<StreamManager, 'want' | 'get' | 'markUsed' | 'isReady'>;
	#global: readonly ContentRef[];
	#rootSize: number;
	#focusCells: ReadonlySet<string> | null = null;
	#groupsShown: readonly boolean[] = [];
	/** the objects of {@link Selection.instances}, by position, reused across frames */
	#rangePool: InstanceRange[] = [];
	/** the objects of {@link Selection.patches}, by position, reused across frames */
	#patchPool: TerrainPatch[] = [];
	/** each node's surface source, reused across frames */
	#surfaces = new Map<TileNode, SurfaceSource>();
	#frame = 0;
	/** by node index: the last frame its instances refined */
	#refinedFrame: Int32Array;
	/** by node index: the last frame with a complete representation to cross-fade from */
	#seenFrame: Int32Array;
	/** by node index: the last frame its conditional subtree was within the detail radius */
	#conditionalFrame: Int32Array;
	/** by `TileTree.reached` index: the last frame the camera was inside its reach */
	#reachedFrame: Int32Array;
	/** active HLOD ↔ detail cross-fades by node index */
	readonly #hlodFades = new Map<number, FadeState>();
	/** active conditional tile fades by node index */
	readonly #conditionalFades = new Map<number, FadeState>();
	/** active reached dynamic-block fades by `TileTree.reached` index */
	readonly #reachedFades = new Map<number, FadeState>();
	/** eye position of the previous traversal, for jump detection */
	readonly #lastEye = [Number.NaN, Number.NaN, Number.NaN];
	/** whether this frame jumped or has `dt <= 0`, snapping transitions instead of starting new fades */
	#jumped = true;
	/** fade progress increment for this frame */
	#fadeStep = 1;
	#zoom = 1;
	/** coarsest nodes that hold a terrain page, collected once from the tree */
	readonly #terrainRoots: TileNode[] = [];
	readonly #tileBounds: Bounds[] = [];
	/** per node index: 1 when the node or a descendant holds conditional refs */
	readonly #hasConditional: Uint8Array;

	/**
	 * @param tree the linked tree
	 * @param stream residency
	 * @param global the tree's global refs, always drawn
	 * @param rootSize edge length of a level-0 tile
	 */
	constructor(
		tree: TileTree,
		stream: Pick<StreamManager, 'want' | 'get' | 'markUsed' | 'isReady'>,
		global: readonly ContentRef[],
		rootSize: number,
	) {
		const hlod = this.#hlodFades;
		const conditional = this.#conditionalFades;
		const reached = this.#reachedFades;
		this.selection = {
			patches: [], instances: [], visited: 0,
			get fading() {
				if (conditional.size || reached.size) return true;
				for (const state of hlod.values()) {
					if (!state.waiting) return true;
				}
				return false;
			},
		};
		this.#tree = tree;
		this.#stream = stream;
		this.#global = global;
		this.#rootSize = rootSize;
		this.#refinedFrame = new Int32Array(tree.nodes.length).fill(-2);
		this.#seenFrame = new Int32Array(tree.nodes.length).fill(-2);
		this.#conditionalFrame = new Int32Array(tree.nodes.length).fill(-2);
		this.#reachedFrame = new Int32Array(tree.reached.length).fill(-2);
		this.#hasConditional = new Uint8Array(tree.nodes.length);
		// Content bounds include overhanging particles, sometimes spanning
		// kilometres. Keep them for visibility. A heightfield and the static
		// layer's load ring use the tile's own horizontal footprint instead.
		for (const node of tree.nodes) {
			if (node.terrain !== null || node.hlod.length > 0) {
				this.#tileBounds[node.index] = {
					min: [node.minX, node.bounds.min[1], node.minZ],
					max: [node.minX + node.size, node.bounds.max[1], node.minZ + node.size],
				};
			}
		}
		const collect = (node: TileNode): void => {
			if (node.terrain !== null) {
				this.#terrainRoots.push(node);
				return;
			}
			for (const child of node.quadrants) {
				if (child !== null) {
					collect(child);
				}
			}
		};
		const markConditional = (node: TileNode): boolean => {
			let has = node.conditional.length > 0;
			for (const child of node.quadrants) {
				if (child !== null && markConditional(child)) {
					has = true;
				}
			}
			if (has) {
				this.#hasConditional[node.index] = 1;
			}
			return has;
		};
		for (const root of tree.roots) {
			collect(root);
			markConditional(root);
		}
	}

	/**
	 * @param view camera and frustum
	 * @param options toggles and thresholds
	 * @param focusCells {@link TileNode.cellId}s whose content loads first, or `null`
	 * @returns this frame's selection (the same object every frame)
	 */
	run(view: SelectionView, options: SelectionOptions, focusCells: ReadonlySet<string> | null): Selection {
		const selection = this.selection;
		selection.patches.length = 0;
		selection.instances.length = 0;
		selection.visited = 0;
		this.#focusCells = focusCells;
		this.#frame++;

		const eye = view.camera.position;
		const dx = eye[0] - this.#lastEye[0];
		const dy = eye[1] - this.#lastEye[1];
		const dz = eye[2] - this.#lastEye[2];
		const jumped =
			this.#frame === 1 ||
			view.dt <= 0 ||
			Number.isNaN(dx) ||
			dx * dx + dy * dy + dz * dz > JUMP_DISTANCE * JUMP_DISTANCE;
		this.#lastEye[0] = eye[0];
		this.#lastEye[1] = eye[1];
		this.#lastEye[2] = eye[2];
		const fadeStep = view.dt > 0 ? Math.min(view.dt, 0.1) / FADE_DURATION : 1;
		this.#jumped = jumped;
		this.#fadeStep = fadeStep;
		// A narrower lens sees a smaller solid angle. Grow the reach of the
		// visible cone by its cube root, keeping ordinary lenses and shadows
		// at the configured world distances. Never scale grass or effect bands.
		this.#zoom = view.camera.detailZoom;
		if (jumped) {
			this.#hlodFades.clear();
			this.#conditionalFades.clear();
			this.#reachedFades.clear();
		} else {
			advanceFades(this.#hlodFades, fadeStep);
			advanceFades(this.#conditionalFades, fadeStep);
			advanceFades(this.#reachedFades, fadeStep);
		}

		if (options.instances && options.global) {
			// Global scenery can live in either the pinned core or a streamed shard.
			for (const ref of this.#global) {
				if (!this.#shows(ref)) {
					continue;
				}
				const item = this.#stream.want(ref.blob, view.pixelFactor);
				if (item !== null) {
					this.#emitRange(item, ref, 0);
				}
			}
		}
		if (options.terrain) {
			for (let i = 0; i < this.#terrainRoots.length; i++) {
				this.#terrain(this.#terrainRoots[i], view, options, null);
			}
		}
		if (options.instances) {
			for (const root of this.#tree.roots) {
				this.#instances(root, view, options, 0);
				if (options.detail && this.#hasConditional[root.index] === 1) {
					this.#conditional(root, view, options);
				}
			}
		}
		if (options.instances && options.detail) {
			this.#reached(view);
		}
		return selection;
	}

	// #region instances

	/**
	 * limits instances to the content that the scene values load
	 *
	 * @param shown per visibility group of the package, whether its content shows
	 */
	setGroupsShown(shown: readonly boolean[]): void {
		this.#groupsShown = shown;
	}

	/**
	 * conditional content has no HLOD stand-in, so it doesn't follow the HLOD refinement. it draws within the
	 * detail distance, as the game's detail layers load; children are no nearer, so they're skipped too
	 */
	#conditional(node: TileNode, view: SelectionView, options: SelectionOptions): void {
		if (this.#hasConditional[node.index] === 0) {
			return;
		}
		this.selection.visited++;
		const eye = view.camera.position;
		const distance = Math.max(distanceToBox(node.bounds.min, node.bounds.max, eye), 1);
		const wasShown = this.#conditionalFrame[node.index] === this.#frame - 1;
		const slack = wasShown ? UNREFINE_SLACK : 0;
		const within = distance < options.detailDistance + slack;
		if (!within && !wasShown && this.#conditionalFades.size === 0) return;
		// A node culled from both the camera and the light never records a
		// shown frame. Starting its fade first would restart it forever at rest.
		const inView = this.#inView(node, view);
		if (inView === null) return;
		const hasConditional = node.conditional.length > 0;
		const fade = stepFade(
			this.#conditionalFades,
			node.index,
			within,
			wasShown,
			hasConditional && distance > options.detailDistance - 32,
			hasConditional,
			this.#jumped,
			this.#fadeStep,
		);
		// keep descending past the ring only while a descendant may still be fading out
		if (fade < 0) {
			if (
				this.#conditionalFades.size === 0 ||
				distance >= options.detailDistance + UNREFINE_SLACK + JUMP_DISTANCE
			) {
				return;
			}
			const quadrants = node.quadrants;
			for (let i = 0; i < quadrants.length; i++) {
				const child = quadrants[i];
				if (child !== null) {
					this.#conditional(child, view, options);
				}
			}
			return;
		}
		if (within) {
			this.#conditionalFrame[node.index] = this.#frame;
		}
		const conditional = node.conditional;
		const groupsShown = this.#groupsShown;
		const stream = this.#stream;
		for (let i = 0; i < conditional.length; i++) {
			const ref = conditional[i];
			if (!(groupsShown[ref.group] ?? false)) {
				continue;
			}
			const item = stream.want(ref.blob, this.#priority(node, view.pixelFactor / distance, inView, distance));
			if (item !== null) {
				this.#emitRange(item, ref, fade);
			}
		}
		const quadrants = node.quadrants;
		for (let i = 0; i < quadrants.length; i++) {
			const child = quadrants[i];
			if (child !== null) {
				this.#conditional(child, view, options);
			}
		}
	}

	/**
	 * conditional content with a reach draws while the camera, standing in for the game's streaming centre, is
	 * inside it, however far its tile (`apps/noclip/docs/viewer/streaming.md#instance-selection`)
	 */
	#reached(view: SelectionView): void {
		const eye = view.camera.position;
		const ex = eye[0];
		const ez = eye[2];
		const groupsShown = this.#groupsShown;
		const reached = this.#tree.reached;
		const reachedFrame = this.#reachedFrame;
		const reachedFades = this.#reachedFades;
		const frame = this.#frame;
		const prevFrame = frame - 1;
		const jumped = this.#jumped;
		const fadeStep = this.#fadeStep;
		const stream = this.#stream;
		let lastNode: TileNode | null = null;
		let lastDistance = 0;
		let lastInView: boolean | null = null;
		for (let i = 0; i < reached.length; i++) {
			const entry = reached[i];
			const r = entry.reach;
			const wasShown = reachedFrame[i] === prevFrame;
			const mx = wasShown ? reachUnloadMargin(r.maxX - r.minX) : 0;
			const mz = wasShown ? reachUnloadMargin(r.maxZ - r.minZ) : 0;
			const inside = ex >= r.minX - mx && ex <= r.maxX + mx && ez >= r.minZ - mz && ez <= r.maxZ + mz;
			if (inside) {
				reachedFrame[i] = frame;
			} else if (!wasShown && reachedFades.size === 0) {
				continue;
			}
			const fade = stepFade(reachedFades, i, inside, wasShown, true, true, jumped, fadeStep);
			if (fade < 0) {
				continue;
			}
			const refs = entry.refs;
			for (let j = 0; j < refs.length; j++) {
				const { node, ref } = refs[j];
				if (!(groupsShown[ref.group] ?? false)) {
					continue;
				}
				if (node !== lastNode) {
					lastNode = node;
					lastDistance = Math.max(distanceToBox(node.bounds.min, node.bounds.max, eye), 1);
					lastInView = this.#inView(node, view);
				}
				if (lastInView === null) {
					continue;
				}
				const item = stream.want(
					ref.blob,
					this.#priority(node, view.pixelFactor / lastDistance, lastInView, lastDistance),
				);
				if (item !== null) {
					this.#emitRange(item, ref, fade);
				}
			}
		}
	}

	/** @returns `true` for a node in view, `false` for one only in the caster volume, `null` for neither */
	#inView(node: TileNode, view: SelectionView): boolean | null {
		const { min, max } = node.bounds;
		const eye = view.camera.position;
		if (boxInFrustum(view.planes, min, max, eye)) {
			return true;
		}
		const casters = view.casters;
		if (casters === null) {
			return null;
		}
		if (
			boxInFrustum(casters.planes, min, max, eye) &&
			boxTouchesShadowLayers(casters.layers, min, max, eye)
		) {
			return false;
		}
		return boxTouchesSpheres(casters.lights, min, max) ? false : null;
	}

	#shows(ref: ContentRef): boolean {
		return this.#groupsShown[ref.group] ?? false;
	}

	/** @param distance from the camera to the node's bounds */
	#priority(node: TileNode, sse: number, inView: boolean, distance: number): number {
		let priority = sse * (inView ? 1 : OFFSCREEN_PRIORITY);
		if (distance < NEAR_DISTANCE * (inView ? this.#zoom : 1)) {
			priority *= NEAR_BOOST;
		} else if (this.#focusCells !== null && node.cellId !== null && this.#focusCells.has(node.cellId)) {
			priority *= FOCUS_BOOST;
		}
		return priority;
	}

	/** appends a row range of a resident block to the selection, in a pooled object */
	#emitRange(item: ContentItem, ref: ContentRef, fade: number): void {
		const out = this.selection.instances;
		const pool = this.#rangePool;
		let range = pool[out.length];
		if (range === undefined) {
			range = { item, first: ref.first, count: ref.count, fade };
			pool.push(range);
		} else {
			range.item = item;
			range.first = ref.first;
			range.count = ref.count;
			range.fade = fade;
			range.handoff = undefined;
		}
		out.push(range);
	}

	/**
	 * wants the node's HLOD refs and, if all are resident (or it has none), appends them to the selection
	 *
	 * @returns whether they were appended
	 */
	#emitHlod(node: TileNode, options: SelectionOptions, priority: number, fade: number): boolean {
		const out = this.selection.instances;
		const start = out.length;
		const hlod = node.hlod;
		const tiers = options.hlodTiers;
		const groupsShown = this.#groupsShown;
		const stream = this.#stream;
		let ready = true;
		for (let i = 0; i < hlod.length; i++) {
			const ref = hlod[i];
			if (!tiers[ref.tier] || !(groupsShown[ref.group] ?? false)) {
				continue;
			}
			const item = stream.want(ref.blob, priority);
			if (item === null) {
				ready = false;
			} else {
				this.#emitRange(item, ref, fade);
			}
		}
		if (!ready) {
			out.length = start;
		}
		return ready;
	}

	/** @returns the finest HLOD tier the node shows, or `null` when it shows none */
	#hlodTier(node: TileNode, options: SelectionOptions): number | null {
		const hlod = node.hlod;
		const tiers = options.hlodTiers;
		const groupsShown = this.#groupsShown;
		let tier: number | null = null;
		for (let i = 0; i < hlod.length; i++) {
			const ref = hlod[i];
			if (tiers[ref.tier] && (groupsShown[ref.group] ?? false)) {
				tier = tier === null ? ref.tier : Math.min(tier, ref.tier);
			}
		}
		return tier;
	}

	/** @returns whether the node's area is fully covered by what was emitted (or needs nothing) */
	#instances(node: TileNode, view: SelectionView, options: SelectionOptions, parentFade: number): boolean {
		this.selection.visited++;
		const inView = this.#inView(node, view);
		if (inView === null) {
			return true;
		}
		// When both a sibling and the parent HLOD are still loading, the partial
		// detail is all we have. Restarting its fade at step one every frame
		// makes even fully loaded foreground models almost transparent.
		const complete = this.#refineInstances(node, view, options, inView, parentFade);
		if (complete) {
			this.#seenFrame[node.index] = this.#frame;
		}
		// off-screen shadow casters never hold back the visible part of the tree.
		return complete || !inView;
	}

	/** emits a node's detail refs (leaf) or recurses into its children, with `fade` */
	#emitRefined(
		node: TileNode,
		view: SelectionView,
		options: SelectionOptions,
		leaf: boolean,
		priority: number,
		fade: number,
	): boolean {
		let complete = true;
		if (leaf) {
			const detail = node.detail;
			const groupsShown = this.#groupsShown;
			const stream = this.#stream;
			for (let i = 0; i < detail.length; i++) {
				const ref = detail[i];
				if (!(groupsShown[ref.group] ?? false)) {
					continue;
				}
				const item = stream.want(ref.blob, priority);
				if (item === null) {
					complete = false;
				} else {
					this.#emitRange(item, ref, fade);
				}
			}
		} else {
			const quadrants = node.quadrants;
			for (let i = 0; i < quadrants.length; i++) {
				const child = quadrants[i];
				if (child !== null) {
					complete = this.#instances(child, view, options, fade) && complete;
				}
			}
		}
		return complete;
	}

	/** {@link #instances} for a node in view or in the caster volume */
	#refineInstances(
		node: TileNode,
		view: SelectionView,
		options: SelectionOptions,
		inView: boolean,
		parentFade: number,
	): boolean {
		const out = this.selection.instances;
		const tier = this.#hlodTier(node, options);
		const hasHlod = tier !== null;
		// Only substitute the tile footprint when a coarser representation
		// exists. Standalone objects may legitimately extend beyond their tile.
		const bounds = hasHlod ? this.#tileBounds[node.index] : node.bounds;
		const distance = Math.max(distanceToBox(bounds.min, bounds.max, view.camera.position), 1);
		const sse = (node.geometricError * view.pixelFactor) / distance;
		const priority = this.#priority(node, sse, inView, distance);
		const leaf = isLeaf(node);
		const frame = this.#frame;
		const prevFrame = frame - 1;
		const seen = this.#seenFrame[node.index] === prevFrame;
		const wasRefined = this.#refinedFrame[node.index] === prevFrame;
		// a leaf refines even without detail of its own (`apps/noclip/docs/viewer/streaming.md#instance-selection`)
		const canRefine = !leaf || options.detail;
		const slack = wasRefined ? UNREFINE_SLACK : 0;
		const ring = hlodRing(tier, options.detailDistance, leaf);
		// Large effects inflate node.bounds. A parent that only casts a shadow
		// or overhangs a screen edge must not pull in an entire high-detail tile.
		const refine = canRefine && (distance < ring + slack ||
			(this.#zoom > 1 && inView && distance < ring * this.#zoom + slack &&
				boxInFrustum(view.planes, bounds.min, bounds.max, view.camera.position)));
		const canFade = !this.#jumped && seen && (hasHlod || leaf);

		const hlodFades = this.#hlodFades;
		let state = hlodFades.size > 0 ? hlodFades.get(node.index) : undefined;
		if (state && state.toShown !== refine) {
			state.toShown = refine;
			state.progress = Math.max(this.#fadeStep, 1 - state.progress);
		} else if (!state && canFade && wasRefined !== refine && this.#fadeStep < 1) {
			state = { toShown: refine, progress: this.#fadeStep };
		}

		const mark = out.length;
		if (state) {
			const incoming = parentFade || encodeFadeIn(state.progress);
			const cover = parentFade || encodeFadeOut(1 - state.progress);
			// Always emit the destination first. Its drawability is known only during mesh selection.
			const ready = refine
				? this.#emitRefined(node, view, options, leaf, priority, incoming)
				: !hasHlod || this.#emitHlod(node, options, priority, incoming);
			const split = out.length;
			const covered = refine
				? !hasHlod || this.#emitHlod(node, options, priority, ready ? cover : parentFade)
				: this.#emitRefined(node, view, options, leaf, priority, ready ? cover : parentFade);
			if (ready && covered) {
				if (refine) this.#refinedFrame[node.index] = frame;
				hlodFades.set(node.index, state);
				if (inView && hasHlod && !parentFade && split > mark && out.length > split) {
					for (let i = mark; i < out.length; i++) out[i].handoff = state;
				}
				return true;
			}

			// A range can be evicted or become newly visible half-way through the dissolve.
			// Never leave the only drawable side at a fractional opacity.
			hlodFades.delete(node.index);
			if (ready) out.length = split;
			const keepPartial = !ready && refine && view.foregroundPending && distance <= 32 && split > mark;
			if (keepPartial) out.length = split;
			else if (!ready && covered && refine && hasHlod) this.#keepHlod(mark, split);
			for (let i = mark; i < out.length; i++) {
				out[i].fade = parentFade;
				out[i].handoff = undefined;
			}
			if (keepPartial || (refine && ready) || (!refine && !ready && covered)) {
				this.#refinedFrame[node.index] = frame;
			}
			return !keepPartial && (ready || (covered && (!refine || hasHlod)));
		}

		if (!refine) {
			return !hasHlod || this.#emitHlod(node, options, priority, parentFade);
		}

		const complete = this.#emitRefined(node, view, options, leaf, priority, parentFade);
		if (complete) {
			this.#refinedFrame[node.index] = frame;
			return true;
		}
		if (!hasHlod) {
			return false;
		}
		// The foreground deadline can expire before a neighbouring instance list arrives.
		// Keep detail we already showed instead of replacing it with a whole block's proxy.
		// A complete tile that later loses a child must still use the usual fallback.
		const continuing = view.retainForeground && !this.#jumped && wasRefined && !seen;
		if ((view.foregroundPending || continuing) && distance <= 32 && out.length > mark) {
			this.#refinedFrame[node.index] = frame;
			return false;
		}
		// the refinement isn't resident yet: keep showing this node's HLOD meanwhile, in its place
		const end = out.length;
		if (!this.#emitHlod(node, options, priority, parentFade)) {
			return false;
		}
		this.#keepHlod(mark, end);
		return true;
	}

	#keepHlod(mark: number, end: number): void {
		const out = this.selection.instances;
		// the pooled objects stay at their positions, so the HLOD's values move down into them
		for (let from = end, to = mark; from < out.length; from++, to++) {
			out[to].item = out[from].item;
			out[to].first = out[from].first;
			out[to].count = out[from].count;
			out[to].fade = out[from].fade;
			out[to].handoff = undefined;
		}
		out.length = mark + (out.length - end);
	}

	// #endregion

	// #region terrain

	/** distance up to which `level`'s pages are fine enough */
	#range(level: number, view: SelectionView, options: SelectionOptions): number {
		return (this.#spacing(level) * view.pixelFactor) / options.terrainPixels;
	}

	/** metres between height samples at `level` */
	#spacing(level: number): number {
		return this.#rootSize / 2 ** level / (TERRAIN_PAGE_SAMPLES - 1);
	}

	/**
	 * @param inherited the finest resident surface page above `node`
	 * @param heightsOnly queue descendants without drawing through a missing parent
	 * @returns false if the parent must cover this quadrant until its height page arrives
	 */
	#terrain(
		node: TileNode,
		view: SelectionView,
		options: SelectionOptions,
		inherited: SurfaceSource | null,
		heightsOnly = false,
	): boolean {
		const terrain = node.terrain;
		if (terrain === null) {
			return false;
		}
		const eye = view.camera.position;
		const { min, max } = this.#tileBounds[node.index];
		const inView = boxInFrustum(view.planes, min, max, eye);
		if (heightsOnly && !inView) return false;
		if (
			!inView &&
			(view.casters === null ||
				!boxInFrustum(view.casters.planes, min, max, eye) ||
				!boxTouchesShadowLayers(view.casters.layers, min, max, eye))
		) {
			return true;
		}
		const distance = Math.max(distanceToBox(min, max, eye), 1);
		const sse = (this.#spacing(node.level) * view.pixelFactor) / distance;
		const priority = this.#priority(node, sse, inView, distance);
		const item = this.#stream.want(terrain.blob, priority);
		const level = node.level;
		const subdivide = level < this.#tree.terrainLeafLevel && distance < this.#range(level + 1, view, options);
		if (item === null || heightsOnly) {
			// Height selection only uses baked bounds and the camera. Avoid
			// serial round trips during startup and telephoto refinement.
			// Surfaces and materials still require actual terrain feedback.
			if (subdivide && inView && (view.foregroundPending || this.#zoom > 1) &&
				this.#stream.get(terrain.blob)?.state !== 'failed') {
				for (const child of node.quadrants) {
					if (child) this.#terrain(child, view, options, null, true);
				}
			}
			return false;
		}
		const isCoarsest = level === this.#tree.terrainRootLevel;
		const morphEnd = isCoarsest ? Infinity : this.#range(level, view, options);
		const morphStart = isCoarsest ? Infinity : morphEnd * MORPH_START;
		const visible = inView && !subdivide ? view.terrainFeedback?.terrainVisible(node.index) : null;
		// until a node's surface page arrives, its patches show the nearest ancestor's, magnified
		let surface = inherited;
		if (inView && options.terrainSurface && node.surface !== null) {
			// skip intermediate downloads while children can cover every quadrant.
			// a failed height or surface read leaves a lasting need for the parent.
			const blob = node.surface.blob;
			const covered =
				subdivide &&
				node.quadrants.every(
					(child) =>
						child?.terrain != null &&
						child.surface !== null &&
						this.#stream.get(child.terrain.blob)?.state !== 'failed' &&
						this.#stream.get(child.surface.blob)?.state !== 'failed',
				);
			const defer = covered || visible === false || (view.foregroundPending && visible !== true);
			const page = defer ? this.#stream.get(blob) : this.#stream.want(blob, priority);
			if (page != null && (!defer || this.#stream.markUsed(blob))) {
				surface = this.#surfaces.getOrInsertComputed(node, () => ({ item: page, node }));
				surface.item = page;
			}
		}
		let detail: ContentItem | null = null;
		if (inView && !subdivide && options.terrainSplat && node.terrainSplat !== null && distance < DETAIL_DISTANCE * this.#zoom) {
			const blob = node.terrainSplat.blob;
			// A gap in an incoming building can reveal the ground for a single
			// frame. Require two hits to start a splat page during loading.
			// The read itself sets retainForeground. Once admitted, use normal
			// coverage or an isolated hit can repeatedly start and cancel it.
			const state = this.#stream.get(blob)?.state ?? 'idle';
			const confirm = state === 'idle' && (view.foregroundPending || view.retainForeground);
			const sampled = confirm ? view.terrainFeedback?.terrainVisible(node.index, true) : visible;
			if (state === 'ready' || sampled === true || (!view.foregroundPending && sampled !== false)) {
				detail = this.#stream.want(blob, priority);
			}
		}
		if (!subdivide) {
			const patch = this.#nextPatch(item, node);
			patch.quadrant = -1;
			patch.morphStart = morphStart;
			patch.morphEnd = morphEnd;
			patch.surface = surface;
			patch.detail = detail;
			return true;
		}
		for (let quadrant = 0; quadrant < 4; quadrant++) {
			const child = node.quadrants[quadrant];
			if (child !== null && this.#terrain(child, view, options, surface)) {
				continue;
			}
			const patch = this.#nextPatch(item, node);
			patch.quadrant = quadrant;
			patch.morphStart = morphStart;
			patch.morphEnd = morphEnd;
			patch.surface = surface;
			patch.detail = null;
		}
		return true;
	}

	/** @returns a pooled patch of `item`'s page, appended to the selection; the caller sets the rest */
	#nextPatch(item: ContentItem, node: TileNode): TerrainPatch {
		const out = this.selection.patches;
		const pool = this.#patchPool;
		let patch = pool[out.length];
		if (patch === undefined) {
			patch = {
				item,
				node,
				bounds: this.#tileBounds[node.index],
				quadrant: -1,
				morphStart: 0,
				morphEnd: 0,
				surface: null,
				detail: null,
			};
			pool.push(patch);
		}
		patch.item = item;
		patch.node = node;
		patch.bounds = this.#tileBounds[node.index];
		out.push(patch);
		return patch;
	}

	// #endregion
}
