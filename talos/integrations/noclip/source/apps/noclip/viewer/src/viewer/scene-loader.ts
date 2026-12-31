import { AnimationKind, type AnimationBlob } from '@endfield/noclip-format/animation';
import { BlobKind } from '@endfield/noclip-format/blobs';
import { CORE_ARCHIVE_INDEX } from '@endfield/noclip-format/manifest';

import {
	RowKind,
	type RowKinds,
	type TierSpan,
	markBillboardRows,
	markClothRows,
} from '../content/instance-rows.ts';
import type { EnvironmentScene } from '../environment/blend.ts';
import { LazyMaterialLooks } from '../looks/material-looks.ts';
import { type DecodePool, instanceJob } from '../package/decode-pool.ts';
import type { ViewerPackage } from '../package/viewer-package.ts';
import { ParticleField } from '../particles/particle-rows.ts';
import type { InstanceRenderer } from '../render/instances/instance-renderer.ts';
import type { IrradianceVolume } from '../render/lighting/irradiance-volume.ts';
import type { MeshRenderer } from '../render/meshes/mesh-renderer.ts';
import type { TerrainRenderer } from '../render/terrain/terrain-renderer.ts';
import { TextureStore } from '../render/textures/texture-store.ts';
import type { WaterLevels } from '../scene-states/water-levels.ts';
import type { GroundSource } from '../scene/ground.ts';
import { levelCellIds } from '../scene/level-pose.ts';
import { type TileTree, buildTileTree } from '../scene/tile-tree.ts';
import { MeshSelector } from '../streaming/mesh-selection.ts';
import { Selector } from '../streaming/selection.ts';
import { StreamManager } from '../streaming/stream-manager.ts';
import { isOutdoor } from '../streaming/stream-visibility.ts';

import { visibleCloth } from './visible-cloth.ts';

/**
 * @returns row kinds per blob, including the HLOD tier of each span, and foliage
 *   blocks that use per-plant bounds
 */
const instanceLayout = (tree: TileTree, pkg: ViewerPackage) => {
	const kinds = new Map<number, RowKinds>();
	const spans = new Map<number, TierSpan[]>();
	// Bind the LOD policy to the owning cells. Crossing the level boundary must
	// not change the bounds of a block already in memory or awaiting decode.
	const cells = new Set<string>();
	if (isOutdoor(pkg.manifest.scene.id)) {
		for (const level of pkg.manifest.levels) {
			for (const id of levelCellIds(pkg.manifest, level)) cells.add(id);
		}
	}
	const perPlant = new Set<number>();
	for (const node of tree.nodes) {
		for (const ref of node.hlod) {
			const list = spans.getOrInsertComputed(ref.blob, () => {
				const created: TierSpan[] = [];
				kinds.set(ref.blob, created);
				return created;
			});
			list.push({ first: ref.first, count: ref.count, tier: ref.tier });
		}
		const outdoorCell = node.cellId !== null && cells.has(node.cellId);
		for (const ref of [...node.detail, ...node.conditional]) {
			kinds.set(ref.blob, RowKind.Detail);
			if (outdoorCell && pkg.blobs[ref.blob].kind === BlobKind.Foliage) {
				perPlant.add(ref.blob);
			}
		}
	}
	for (const ref of pkg.tree.global) {
		kinds.set(ref.blob, RowKind.Global);
	}
	return { kinds, perPlant };
};

/**
 * the coarse layer, pinned at load: the core archive's height pages and instance blocks (coarse terrain,
 * every HLOD block, global scenery), and where the terrain draws surfaces, its surface pages.
 */
const coreBlobs = (
	pkg: Pick<ViewerPackage, 'blobs' | 'manifest'>,
	options: { surfaces: boolean },
): number[] => {
	const blobs: number[] = [];
	for (let i = 0; i < pkg.blobs.length; i++) {
		const blob = pkg.blobs[i];
		if (blob.archive !== CORE_ARCHIVE_INDEX) {
			continue;
		}
		switch (blob.kind) {
			case BlobKind.TerrainHeights:
			case BlobKind.Instances: {
				blobs.push(i);
				break;
			}
			case BlobKind.TerrainSurface: {
				if (options.surfaces) {
					blobs.push(i);
				}
				break;
			}
		}
	}
	return blobs;
};

/** what the level list needs */
export interface LevelEntry {
	id: string;
	name: string;
	instances: number;
}

/** an open package, streaming into the renderers */
export interface LoadedScene {
	cloth: ReturnType<typeof visibleCloth>;
	pkg: ViewerPackage;
	tree: TileTree;
	stream: StreamManager;
	/** ground height queries over the resident coarse terrain */
	ground: GroundSource & EnvironmentScene;
	selector: Selector;
	/** per-instance LOD selection, when the package has converted geometry */
	meshes: MeshSelector | null;
	/** off-thread particle evaluator, destroyed on unload */
	particles: ParticleField;
	textures: TextureStore;
	/** the package's converted geometries, and how many of them converted */
	geometries: { ready: number; total: number };
	levels: LevelEntry[];
}

/** the long-lived systems a scene streams into */
export interface SceneDeps {
	guarded: boolean;
	loadCloth: Parameters<typeof visibleCloth>[2];
	/** invalidate any selection made while a deferred particle table was pending */
	particlesReady: () => void;
	device: GPUDevice;
	/** whether the device has BC textures */
	bc: boolean;
	pool: DecodePool;
	terrain: TerrainRenderer;
	instances: InstanceRenderer;
	meshes: MeshRenderer;
	/** the volume, already set to the package's (`setPackage`) */
	irradiance: IrradianceVolume;
	/** tracks the instance blocks that water volumes move */
	waterLevels: WaterLevels;
	/** the streamed content budget, bytes */
	budgetBytes: number;
	/** the longest side a texture's finest streamed level may have, texels; 0 for full resolution */
	maxTexels: number;
}

/**
 * wires an opened package to the renderers: a texture store, a stream manager whose residency handlers upload
 * into the renderers, the core blobs pinned, and the selectors. the caller destroys the stream and the store
 * when it drops the scene.
 *
 * @param pkg the opened package
 * @param deps the systems it streams into
 * @returns the scene
 */
export const openScene = (pkg: ViewerPackage, deps: SceneDeps): LoadedScene => {
	const { terrain, instances, meshes, irradiance, waterLevels } = deps;
	deps.pool.setChains(pkg.chains);
	const manifest = pkg.manifest;
	const tree = buildTileTree(manifest, pkg.tree);
	const textures = new TextureStore(deps.device, pkg.textures, { bc: deps.bc });
	textures.maxTexels = deps.maxTexels;
	const particles = new ParticleField(
		pkg.particles,
		instances,
		pkg.readParticles && {
			load: pkg.readParticles,
			ready: deps.particlesReady,
		},
	);
	const { kinds, perPlant } = instanceLayout(tree, pkg);
	const cloth = visibleCloth(pkg, instances, deps.loadCloth);
	const stream: StreamManager = new StreamManager(
		pkg,
		deps.pool,
		{
			heights: {
				upload: (blob, decoded, { pinned }) =>
					terrain.upload(decoded, {
						keepSamples: pinned || pkg.blobs[blob].archive === pkg.coarseArchive,
					}),
				release: (_blob, resident) => terrain.release(resident),
			},
			surface: {
				job: (_blob, stored) => ({ kind: 'surface', ...stored, expand: !deps.bc }),
				upload: (_blob, decoded) => terrain.uploadSurface(decoded),
				release: (_blob, resident) => terrain.releaseSurface(resident),
			},
			splat: {
				job: (_blob, stored) => ({ kind: 'splat', ...stored, expand: !deps.bc }),
				upload: (_blob, decoded) => {
					const page = terrain.uploadSplat(decoded);
					if (page !== null) {
						stream.pin(page.layerBlobs);
					}
					return page;
				},
				release: (_blob, resident) => terrain.releaseSplat(resident),
			},
			layer: {
				job: (blob, stored) => {
					const splat = manifest.terrain?.splat;
					if (deps.bc || !splat || splat.textureFormat === 'rgba8' ||
						(splat.normalFormat === 'rgba8' && splat.normal.includes(blob))) {
						return { kind: 'layer', ...stored };
					}
					return {
						kind: 'layer', ...stored,
						expand: {
							format: 'bc7-rgba-unorm', width: splat.textureSize, height: splat.textureSize,
							depthOrArrayLayers: 1, levels: splat.textureLevels,
						},
					};
				},
				upload: (blob, decoded) => terrain.uploadLayer(blob, decoded),
				// pinned for the package's lifetime; its array goes with the next `setSplat`
				release: () => {},
			},
			instances: {
				job: (blob, stored) => {
					const job = instanceJob(pkg.blobs[blob].kind, stored, kinds.get(blob) ?? []);
					if (perPlant.has(blob)) job.perPlant = true;
					return job;
				},
				upload: (_blob, decoded) => {
					// the decode worker doesn't hold the chains or cloth table
					markBillboardRows(decoded, pkg.chains);
					if (cloth.ready) {
						markClothRows(decoded, pkg.cloth);
					}
					const resident = instances.upload(decoded);
					if (resident !== null) {
						cloth.track(resident, decoded.cloths);
						waterLevels.track(resident);
					}
					return resident;
				},
				release: (_blob, resident) => {
					particles.release(resident);
					cloth.release(resident);
					waterLevels.untrack(resident);
					instances.release(resident);
				},
			},
			geometry: {
				upload: (blob, decoded) => meshes.upload(blob, decoded),
				release: (_blob, resident) => meshes.release(resident),
			},
			texture: {
				job: (blob, stored) => ({
					kind: 'texture', ...stored, jump: textures.mipJump(blob), expand: textures.expansion(blob),
				}),
				upload: (blob, decoded) => textures.upload(blob, decoded),
				release: (blob) => textures.release(blob),
			},
			irradiance: {
				upload: (_blob, decoded) => irradiance.upload(decoded),
				release: (_blob, resident) => irradiance.release(resident),
			},
			animation: {
				upload: (_blob, decoded) => ({
					kind: 'animation',
					bytes: animationClipBytes(decoded.clip),
					clip: decoded.clip,
				}),
				release: () => {},
			},
		},
		{
			budgetBytes: deps.budgetBytes,
			maxRequests: deps.guarded ? 8 : 32,
			guarded: deps.guarded,
			uploadBytesPerFrame: (deps.guarded ? 4 : 12) * 2 ** 20,
		},
	);
	terrain.setSplat(manifest.terrain?.splat ?? null);
	stream.pin(coreBlobs(pkg, { surfaces: terrain.surfaces }));

	const geometries = pkg.geometries;
	let geometriesReady = 0;
	for (let id = 0; id < geometries.count; id++) {
		if (geometries.blob(id) !== null) {
			geometriesReady++;
		}
	}
	return {
		pkg,
		cloth,
		tree,
		stream,
		ground: {
			manifest,
			environment: pkg.environment,
			tree,
			heights: (blob) => {
				const item = stream.get(blob);
				// a pose query can be outside the frustum. pin the same coarse samples the
				// full package would have retained, even if this tile never gets drawn.
				if (pkg.blobs[blob].archive === pkg.coarseArchive && !item?.pinned) {
					stream.pin([blob]);
				}
				const resident = item?.resident;
				return resident?.kind === 'heights' ? resident.samples : null;
			},
		},
		selector: new Selector(tree, stream, pkg.tree.global, manifest.tree.rootSize),
		meshes:
			geometriesReady > 0
				? new MeshSelector({
						chains: pkg.chains,
						geometries,
						looks: new LazyMaterialLooks(pkg.materials),
						stream,
						textures,
						particles,
					})
				: null,
		particles,
		textures,
		geometries: { ready: geometriesReady, total: geometries.count },
		levels: manifest.levels.map((level) => ({
			id: level.id,
			name: level.name ?? level.id,
			instances: level.instances,
		})),
	};
};

const animationClipBytes = (clip: AnimationBlob): number => {
	switch (clip.kind) {
		case AnimationKind.Skin: {
			return clip.matrices.byteLength;
		}
		case AnimationKind.Transform: {
			return clip.frames.byteLength;
		}
		case AnimationKind.Material: {
			let bytes = 0;
			for (const track of clip.tracks) {
				bytes += track.samples.byteLength;
			}
			return bytes;
		}
		default: {
			return 64;
		}
	}
};
