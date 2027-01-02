import { compactFrame } from './core/frame-core.ts';
import { packedOutputs } from './core/gbuffer-outputs.ts';
import tgpu, { common } from 'typegpu';

import { fsScreenDrop, vsScreenDrop } from './weather/screen-rain-drop-shader.ts';
import { fsFarRain, vsFarRain } from './weather/far-rain-shader.ts';
import { fsSplash, vsSplash } from './weather/rain-splash-shader.ts';
import { fsRain, vsRain } from './weather/scene-effect-rain-shader.ts';
import { fsSnow, vsSnow } from './weather/scene-effect-snow-shader.ts';
import { csFroxelInject, csFroxelIntegrate } from './sky/volumetric-fog-shader.ts';
import { fsDeferredLighting, fsLightGrid } from './lighting/deferred-lighting-shader.ts';
import { fsTerrainMain, fsTerrainShadow, fsTerrainWire, vsTerrain } from './terrain/terrain-shader.ts';
import { fsBoxFill, fsBoxWire, vsBoxFill, vsBoxFillList, vsBoxWire, vsBoxWireList } from './instances/instance-boxes-shader.ts';
import { fsWater, fsWaterDepth, vsWater } from './water/water-shader.ts';
import { fsDecalGbuffer, fsWetnessDecal } from './meshes/effects/decal-gbuffer.ts';
import { fsMistCard, fsMistVolume } from './meshes/effects/mist.ts';
import { fsRadialBlur, fsRefract } from './meshes/effects/screen.ts';
import { fsEffect, fsEffectDecal, fsEffectMultiply, fsEffectOpaque } from './meshes/effects/stack.ts';
import { vsEffect } from './meshes/effects/vertex.ts';
import { fsWaterFoam } from './meshes/effects/water-foam.ts';
import { fsOpaqueLit } from './meshes/surfaces/lit.ts';
import { fsCutoutOverlay, fsFoliage, fsOpaque, fsOpaquePbr } from './meshes/surfaces/surface.ts';
import { fsTransparent } from './meshes/surfaces/transparent.ts';
import { fsCutoutDepth, fsDepth, fsDepthFade, vsCutoutDepth, vsDepth, vsDepthFade, vsDepthLit, vsMain, vsLit } from './meshes/surfaces/vertex.ts';

/** Standalone programs with fixed bindings. The web release resolves them at build time. */
const native = {
	screenDrops: () => tgpu.resolve([vsScreenDrop, fsScreenDrop]),
	rain: () => tgpu.resolve([vsRain, fsRain]),
	snow: () => tgpu.resolve([vsSnow, fsSnow]),
	farRain: () => tgpu.resolve([vsFarRain, fsFarRain]),
	splash: () => tgpu.resolve([vsSplash, fsSplash]),
	fogInject: () => tgpu.resolve([csFroxelInject]),
	fogIntegrate: () => tgpu.resolve([csFroxelIntegrate]),
	lighting: () => tgpu.resolve([common.fullScreenTriangle, fsDeferredLighting, fsLightGrid]),
	terrain: () => tgpu.resolve([vsTerrain, fsTerrainMain, fsTerrainWire, fsTerrainShadow]),
	boxes: () => tgpu.resolve([vsBoxFill, vsBoxFillList, vsBoxWire, vsBoxWireList, fsBoxFill, fsBoxWire]),
	water: () => tgpu.resolve([vsWater, fsWater, fsWaterDepth]),
	lit: () => tgpu.resolve([vsLit, vsDepthLit, vsDepth, vsDepthFade, vsCutoutDepth, fsDepth, fsDepthFade, fsCutoutDepth, fsOpaqueLit]),
	surface: () => tgpu.resolve([vsMain, fsOpaque, fsCutoutOverlay]),
	foliage: () => tgpu.resolve([vsMain, fsFoliage]),
	pbr: () => tgpu.resolve([vsMain, fsOpaquePbr]),
	transparent: () => tgpu.resolve([vsMain, fsTransparent]),
	effectStack: () => tgpu.resolve([vsEffect, fsEffectOpaque, fsEffect, fsEffectDecal, fsEffectMultiply]),
	effectDecal: () => tgpu.resolve([vsEffect, fsDecalGbuffer, fsWetnessDecal]),
	foam: () => tgpu.resolve([vsEffect, fsWaterFoam]),
	refraction: () => tgpu.resolve([vsEffect, fsRefract, fsRadialBlur]),
	mist: () => tgpu.resolve([vsEffect, fsMistCard, fsMistVolume]),
};

const limited = (stages: Parameters<typeof tgpu.resolve>[0]) =>
	tgpu.resolve(stages, { config: cfg => cfg.with(compactFrame, true) });
const compactEffects = () => limited([vsEffect, fsEffectOpaque, fsEffect, fsEffectDecal, fsEffectMultiply]);

export const programs = {
	compactLighting: () => limited([common.fullScreenTriangle, fsDeferredLighting, fsLightGrid]),
	compactWater: () => limited([vsWater, fsWater, fsWaterDepth]),
	compactTransparent: () => limited([vsMain, fsTransparent]),
	compactEffects,
	packedCompactEffects: () => packedOutputs(compactEffects()),
	...native,
	packedTerrain: () => packedOutputs(native.terrain()),
	packedBoxes: () => packedOutputs(native.boxes()),
	packedLit: () => packedOutputs(native.lit()),
	packedSurface: () => packedOutputs(native.surface()),
	packedFoliage: () => packedOutputs(native.foliage()),
	packedPbr: () => packedOutputs(native.pbr()),
	packedEffectStack: () => packedOutputs(native.effectStack()),
};
