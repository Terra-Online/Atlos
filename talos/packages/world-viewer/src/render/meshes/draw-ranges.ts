/**
 * the mesh draws as data: the ranges a frame's draws are prepared in, the phases that draw a range with one
 * set of pipelines, and the passes that run phases. adding a queue means a row in {@link DRAW_RANGES}, a
 * phase in {@link PHASES} and its pipelines in mesh-pipelines.ts.
 *
 * @module
 */

import type { LookQueue } from '../../looks/look.ts';

/** the draws a phase runs over: those of one look queue, or the lean Lit subset of opaque */
export type DrawRange = LookQueue | 'opaqueLit' | 'opaquePbr';

/** how a range's buckets are sorted (comparators in draw-order.ts) */
export type RangeOrder = 'pipelineThenNearest' | 'bindings' | 'stencilWritesThenBindings';

/** a range's place in the frame's draws */
export interface DrawRangeInfo {
	range: DrawRange;
	order: RangeOrder;
	/**
	 * whether its draws are scene effects, whose material group also binds the main pass's outputs and is built
	 * when their pass encodes
	 */
	effect: boolean;
}

/** every range, in the order the frame's draws are prepared */
export const DRAW_RANGES: readonly DrawRangeInfo[] = [
	// depth-writing draws: early depth testing rewards nearest first
	{ range: 'opaqueLit', order: 'pipelineThenNearest', effect: false },
	{ range: 'opaquePbr', order: 'pipelineThenNearest', effect: false },
	{ range: 'opaque', order: 'pipelineThenNearest', effect: false },
	{ range: 'cutout', order: 'pipelineThenNearest', effect: false },
	// alpha-tested mesh decals (`HGRP/Lit` `_ZWRITE_OFF`) drawn over opaque/cutout depth without writing depth
	{ range: 'cutoutOverlay', order: 'bindings', effect: false },
	{ range: 'effectOpaque', order: 'bindings', effect: true },
	{ range: 'stencilMask', order: 'bindings', effect: false },
	{ range: 'transparent', order: 'bindings', effect: false },
	{ range: 'transparentDepthWrite', order: 'bindings', effect: false },
	// effects that write the stencil first, so the effects testing it see the whole mask
	{ range: 'effect', order: 'stencilWritesThenBindings', effect: true },
	// after `effect` so a depth-only proxy sharing a waterfall sheet's sort band and position draws after it
	{ range: 'transparentDepthOnly', order: 'bindings', effect: false },
	{ range: 'effectDecal', order: 'bindings', effect: true },
	{ range: 'mist', order: 'bindings', effect: true },
	{ range: 'mistVolume', order: 'bindings', effect: true },
	{ range: 'litDecal', order: 'bindings', effect: true },
	{ range: 'wetnessDecal', order: 'bindings', effect: true },
	{ range: 'screenMultiply', order: 'bindings', effect: true },
	{ range: 'refractOpaque', order: 'pipelineThenNearest', effect: true },
	{ range: 'refract', order: 'bindings', effect: true },
	{ range: 'radialBlur', order: 'bindings', effect: true },
	{ range: 'radialBlurThrough', order: 'bindings', effect: true },
	{ range: 'waterFoam', order: 'bindings', effect: true },
	{ range: 'waterFoamBehind', order: 'bindings', effect: true },
	{ range: 'waterFoamThrough', order: 'bindings', effect: true },
];

/**
 * the vertex streams a phase's pipelines read, in buffer slot order: every stream, positions alone (opaque
 * shadow casters), or positions and the UV sets (alpha-tested ones)
 */
export type VertexStreams = 'all' | 'position' | 'uv';

/** one run over one of a pass's draw ranges, with a pipeline per face culling and UV format */
export interface DrawPhase {
	key: string;
	range: DrawRange;
	/** whether the pipeline reads the material's textures; if not, any material group will do */
	textured: boolean;
	/**
	 * over only the draws whose materials cast shadows, cast-only ones included; otherwise over the draws in
	 * view
	 */
	shadow: boolean;
	streams: VertexStreams;
}

/** a phase that shades a range in view, reading every stream */
const shading = (key: string, range: DrawRange): DrawPhase => ({
	key,
	range,
	textured: true,
	shadow: false,
	streams: 'all',
});

/** every phase, by name */
export const PHASES = {
	/**
	 * the opaque meshes' depth, laid down before the terrain and the shading so each pixel is shaded once: the
	 * opaque phase then shades only where its depth equals this
	 */
	prepassLit: {
		key: 'mesh/prepass-lit',
		range: 'opaqueLit',
		textured: false,
		shadow: false,
		streams: 'position',
	},
	prepass: { key: 'mesh/prepass', range: 'opaque', textured: false, shadow: false, streams: 'position' },
	opaqueLit: shading('mesh/opaque-lit', 'opaqueLit'),
	opaquePbr: shading('mesh/opaque-pbr', 'opaquePbr'),
	opaque: shading('mesh/opaque', 'opaque'),
	cutoutDepth: { key: 'mesh/cutout-depth', range: 'cutout', textured: true, shadow: false, streams: 'uv' },
	foliageShade: shading('mesh/foliage-shade', 'cutout'),
	cutoutShade: shading('mesh/cutout-shade', 'cutout'),
	cutoutOverlay: shading('mesh/cutout-overlay', 'cutoutOverlay'),
	stencilMask: {
		key: 'mesh/stencil-mask',
		range: 'stencilMask',
		textured: false,
		shadow: false,
		streams: 'position',
	},
	transparent: shading('mesh/transparent', 'transparent'),
	transparentDepthWrite: shading('mesh/transparent-depth-write', 'transparentDepthWrite'),
	transparentDepthOnly: {
		key: 'mesh/transparent-depth-only',
		range: 'transparentDepthOnly',
		textured: false,
		shadow: false,
		streams: 'position',
	},
	effectOpaque: shading('mesh/effect-opaque', 'effectOpaque'),
	effect: shading('mesh/effect', 'effect'),
	effectDecal: shading('mesh/effect-decal', 'effectDecal'),
	mist: shading('mesh/mist', 'mist'),
	mistVolume: shading('mesh/mist-volume', 'mistVolume'),
	litDecal: shading('mesh/lit-decal', 'litDecal'),
	wetnessDecal: shading('mesh/wetness-decal', 'wetnessDecal'),
	screenMultiply: shading('mesh/effect-multiply', 'screenMultiply'),
	refract: shading('mesh/refract', 'refract'),
	refractOpaque: shading('mesh/refract-opaque', 'refractOpaque'),
	radialBlur: shading('mesh/radial-blur', 'radialBlur'),
	radialBlurThrough: shading('mesh/radial-blur-through', 'radialBlurThrough'),
	waterFoam: shading('mesh/water-foam', 'waterFoam'),
	waterFoamBehind: shading('mesh/water-foam-behind', 'waterFoamBehind'),
	waterFoamThrough: shading('mesh/water-foam-through', 'waterFoamThrough'),
	shadowOpaqueLit: {
		key: 'mesh/shadow/opaque',
		range: 'opaqueLit',
		textured: false,
		shadow: true,
		streams: 'position',
	},
	shadowOpaque: {
		key: 'mesh/shadow/opaque',
		range: 'opaque',
		textured: false,
		shadow: true,
		streams: 'position',
	},
	shadowCutout: { key: 'mesh/shadow/cutout', range: 'cutout', textured: true, shadow: true, streams: 'uv' },
	lightShadowOpaqueLit: {
		key: 'mesh/light-shadow/opaque',
		range: 'opaqueLit',
		textured: false,
		shadow: true,
		streams: 'position',
	},
	lightShadowOpaque: {
		key: 'mesh/light-shadow/opaque',
		range: 'opaque',
		textured: false,
		shadow: true,
		streams: 'position',
	},
	lightShadowCutout: {
		key: 'mesh/light-shadow/cutout',
		range: 'cutout',
		textured: true,
		shadow: true,
		streams: 'uv',
	},
} as const satisfies Record<string, DrawPhase>;

/** the passes that draw meshes */
export type MeshPass = SurfacePass | EffectPass | 'shadow' | 'lightShadow' | 'afterDof';

/** passes over the main pass's targets */
export type SurfacePass = 'prepass' | 'main' | 'effectOpaque';

/** passes of scene effects, which read the main pass's outputs */
export type EffectPass =
	| 'decals'
	| 'wetnessDecals'
	| 'transparent'
	| 'multiply'
	| 'refractOpaque'
	| 'refract'
	| 'waterFoam';

/** each pass's phases, in the order they draw */
export const PASS_PHASES: Record<MeshPass, readonly DrawPhase[]> = {
	// alpha-tested cut-outs lay down their depth before the terrain too, so it isn't shaded under leaves and grass
	prepass: [PHASES.prepassLit, { ...PHASES.prepass, range: 'opaquePbr' }, PHASES.prepass, PHASES.cutoutDepth],
	// stencil masks after the surfaces they're tested against
	main: [
		PHASES.opaqueLit,
		PHASES.opaquePbr,
		PHASES.opaque,
		PHASES.cutoutShade,
		PHASES.cutoutOverlay,
		PHASES.stencilMask,
	],
	// opaque VFXBaseV2 layers, drawn in the main pass with the full lighting frame group
	effectOpaque: [PHASES.effectOpaque],
	// `HGRP/DecalLit` boxes blended directly into the G-buffer after the main pass, before deferred lighting
	decals: [PHASES.litDecal],
	// `HGRP/WetnessDecal` boxes written with `max` blending into the wetness mask before deferred lighting
	wetnessDecals: [PHASES.wetnessDecal],
	transparent: [
		PHASES.transparent,
		PHASES.transparentDepthWrite,
		PHASES.effect,
		PHASES.transparentDepthOnly,
		PHASES.effectDecal,
		PHASES.mist,
		PHASES.mistVolume,
	],
	// effects that multiply the composited scene, drawn over it
	multiply: [PHASES.screenMultiply],
	// effects that sample a copy of the composited scene, drawn over it after the multiplies: those that replace
	// it and write depth, then those that blend over it, as the game's distortion pass draws its opaque list
	// before its transparent one. the first pass writes the depth the second binds, so they're separate
	refractOpaque: [PHASES.refractOpaque],
	refract: [PHASES.refract, PHASES.radialBlur, PHASES.radialBlurThrough],
	// WaterDecal boxes, drawn into the water's foam before the water draws: those the game depth-tests in front
	// of the scene, then those it tests behind it, then those it doesn't test
	waterFoam: [PHASES.waterFoam, PHASES.waterFoamBehind, PHASES.waterFoamThrough],
	shadow: [
		PHASES.shadowOpaqueLit,
		{ ...PHASES.shadowOpaque, range: 'opaquePbr' },
		PHASES.shadowOpaque,
		PHASES.shadowCutout,
	],
	lightShadow: [
		PHASES.lightShadowOpaqueLit,
		{ ...PHASES.lightShadowOpaque, range: 'opaquePbr' },
		PHASES.lightShadowOpaque,
		PHASES.lightShadowCutout,
	],
	afterDof: [
		PHASES.transparent,
		PHASES.effect,
		PHASES.effectDecal,
		PHASES.mist,
		PHASES.mistVolume,
		PHASES.screenMultiply,
		PHASES.refract,
	],
};

/**
 * the ranges the transparent pass draws: one list sorted far to near across all of them, by each instance's
 * distance (sorted-runs.ts)
 */
export const SORTED_RANGES: ReadonlySet<DrawRange> = new Set(
	PASS_PHASES.transparent.map(({ range }) => range),
);
