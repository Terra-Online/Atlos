import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { Context } from '3d-data-builder/install/context';
import { encodeAssembliesTable } from '@endfield/noclip-format/assemblies';
import { encodeClothTable } from '@endfield/noclip-format/cloth';
import { encodeGeometryTable } from '@endfield/noclip-format/geometry-table';
import { encodeChains } from '@endfield/noclip-format/instances';
import { encodeIrradianceTable } from '@endfield/noclip-format/irradiance';
import { encodeLightsTable } from '@endfield/noclip-format/lights';
import { encodeLutsTable } from '@endfield/noclip-format/luts';
import {
	CORE_ARCHIVE,
	CORE_PATHS,
	type FireSeedInfo,
	PACKAGE_FORMAT,
	PACKAGE_VERSION,
} from '@endfield/noclip-format/manifest';
import type { MaterialTable } from '@endfield/noclip-format/materials';
import { encodeReflectionProbesTable } from '@endfield/noclip-format/reflection-probes';
import { encodeTextureTable } from '@endfield/noclip-format/texture-table';
import { tileAt } from '@endfield/noclip-format/tiles';
import { ContentKind, encodeTree } from '@endfield/noclip-format/tree';

import { defaultSceneStates } from '3d-data-builder/game/state/scene-conditions';
import { loadWaterDrains } from '../game/water/water-drains.ts';

import { ARCHIVE_CAP, ArchiveLayout, TERRAIN_LAYER_STEM } from './archives.ts';
import { BlobDir } from './cache/blob-file.ts';
import { BlobStore } from './cache/blob-store.ts';
import { PackCache } from './cache/pack-cache.ts';
import { type AssetConversion, convertAssets, pendingAssets, type PlacedTexture } from './compile/assets.ts';
import { ConvertPool } from './compile/convert-pool.ts';
import { SHARED_GROUP } from './control-registry.ts';
import { assetRows, DebugLog, type DebugFile, STAND_INS_FILE, writeDebug } from './debug.ts';
import { collectEntities } from './discover/entities.ts';
import { chainDraw, PackContent } from './discover/pack-content.ts';
import { packInstances } from './instances/instance-blocks.ts';
import { TileTreeBuilder } from './instances/tile-tree.ts';
import { checkOutDir, siblingDir, swapIn } from './output-dir.ts';
import { PhaseTimer } from './phase-timer.ts';
import { blobTotals, type PackReport, ready, treeTotals } from './report.ts';
import { indexScene, type SceneSelection } from './scene-index.ts';
import type { PackSession } from './session.ts';
import { addSceneStateControls, buildSceneStates, progressionControls } from './states.ts';
import { finishCloth, packCloth } from './tables/cloth.ts';
import {
	finishEnvironments,
	gateEnvironments,
	indexEnvironmentControls,
	planEnvironments,
} from './tables/environments.ts';
import { packIrradiance, packIrradianceRegions, sceneStateBakeCondition } from './tables/irradiance.ts';
import { finishReflectionProbes, planReflectionProbes } from './tables/reflection-probes.ts';
import { packTerrain } from './tables/terrain.ts';
import { finishWater, gateWater, indexWaterControls, planWater } from './tables/water.ts';
import { binaryTable, type CoreMember, jsonTable, writePackage } from './write.ts';

/** what to pack and how */
export interface PackOptions extends SceneSelection {
	/** package root; must be empty, absent, or hold a previous package (which is replaced) */
	outDir: string;
	/** zstd level of geometry, instance, terrain height and splat blobs */
	zstdLevel: number;
	/** zstd level of textures, terrain surface pages and layer textures */
	textureZstdLevel: number;
	/** optional max packed texture edge in texels (drops top mip pieces; reuses full cache) */
	maxTextureSize?: number | null;
	/** convert geometry, materials and textures; without, their table entries stay `pending` */
	convertAssets: boolean;
	/** worker threads converting meshes and textures */
	jobs: number;
	/** the pack cache directory (see `pack-cache.ts`), or `null` to convert everything afresh */
	cacheDir: string | null;
	/** optional multi-scene session sharing cache, workers, and install tables across scenes */
	session?: PackSession;
	/** Final directory when a session publishes the staged package before closing. */
	publishedDir?: string;
	/** progress output */
	log: (line: string) => void;
}

/** materials decoded concurrently */
const MATERIAL_CONCURRENCY = 16;

/**
 * placeholder error model until the game's HLOD switch distances are known: a node's geometric error is this
 * fraction of its edge length (64 m leaf → 4 m). tunable in the viewer through its SSE threshold
 */
const ERROR_PER_EDGE = 1 / 16;

/** `WaterVolumeManager.m_waterDecalPositionOffset.y`, lifting each volume's surface decal 1 cm above the water */
const WATER_VOLUME_DECAL_Y_OFFSET = 0.01;

/**
 * packs one streaming scene into a viewer package. the phases run in a fixed order
 * (apps/noclip/docs/packing.md#phases), each one's results committed in id order, so the same install and
 * options give byte-identical archives
 *
 * @param context VFS, world index and asset resolver
 * @param options what to pack
 * @returns sizes, counts and timings
 * @throws {Error} if the output directory holds something other than a package, or the scene is unknown
 */
export const packScene = async (context: Context, options: PackOptions): Promise<PackReport> => {
	const timer = new PhaseTimer(options.log);
	// a package being replaced lends its unchanged archives to the new one
	const previous = (await checkOutDir(options.outDir)) ? options.outDir : null;
	// the package is written here and swapped in when complete, so a viewer never reads a partial one
	const stage = siblingDir(options.outDir, 'staging');
	await rm(stage, { recursive: true, force: true });
	await mkdir(stage, { recursive: true });
	const session = options.session ?? null;
	let cache: PackCache | null = null;
	if (session !== null) {
		cache = session.cache;
	} else if (options.cacheDir !== null) {
		cache = await PackCache.open(options.cacheDir);
	}
	cache?.beginScene();
	// scratch space for the debug log, and for blobs when there's no cache to hold them
	const spool = join(stage, '.spool');
	// lazily shared worker pool: starts no workers when everything hits the cache, and serves both zstd block
	// compression (offloading from libuv's 4-thread pool) and mesh/texture conversion
	let ownedPoolPromise: Promise<ConvertPool> | null = null;
	const getPool = (): Promise<ConvertPool> => {
		if (session !== null) {
			return session.sharedPool().then((shared) => {
				if (shared !== null) {
					return shared;
				}
				return (ownedPoolPromise ??= context.world.manifest().then(
					(manifest) =>
						new ConvertPool(options.jobs, {
							gameData: context.config.gameData,
							keys: context.keys,
							blobDir: (cache?.blobs ?? new BlobDir(spool)).root,
							cacheDb: cache?.dbPath ?? null,
							manifest: manifest.bytes,
						}),
				));
			});
		}
		return (ownedPoolPromise ??= context.world.manifest().then(
			(manifest) =>
				new ConvertPool(options.jobs, {
					gameData: context.config.gameData,
					keys: context.keys,
					blobDir: (cache?.blobs ?? new BlobDir(spool)).root,
					cacheDb: cache?.dbPath ?? null,
					manifest: manifest.bytes,
				}),
		));
	};
	const closeOwnedPool = async (): Promise<void> => {
		if (ownedPoolPromise !== null) {
			await (await ownedPoolPromise).close();
		}
	};
	const store = new BlobStore(cache?.blobs ?? new BlobDir(spool), {
		zstdLevel: options.zstdLevel,
		archiveCap: ARCHIVE_CAP,
		core: CORE_ARCHIVE,
		memo: cache,
		...(options.convertAssets && options.jobs > 0
			? { compress: async (raw, level) => (await getPool()).compress(raw, level) }
			: {}),
	});
	try {
		// #region setup
		const scene = await indexScene(context, options, { cache });
		const content = await PackContent.create(context.world, scene, options.log);
		const { controls } = content;
		const layout = new ArchiveLayout(scene.grid);
		const builder = new TileTreeBuilder(scene.grid);
		const progressions = await progressionControls(context.world, scene.id);
		timer.end('setup');
		// #endregion

		const entities = await collectEntities(context, content, progressions, cache);
		// only the entities phase decodes MemoryPack data; keep it warm across multi-scene sessions
		if (session === null) {
			context.releaseMemoryPack();
		}
		timer.end('entities');

		// #region terrain
		let terrain: Awaited<ReturnType<typeof packTerrain>> | null = null;
		if (scene.terrain !== null) {
			terrain = await packTerrain(context, store, cache, {
				scene: scene.id,
				terrainScene: scene.terrain.scene,
				surface: scene.terrain.surface,
				terrain: scene.terrain.info,
				grid: scene.grid,
				includesTile: (key) => scene.subset.includesTile(key),
				stemOf: (key) => layout.stemOf(key),
				layerStem: TERRAIN_LAYER_STEM,
				zstdLevel: options.zstdLevel,
				textureZstdLevel: options.textureZstdLevel,
				log: options.log,
			});
			const whole = { tier: 0, group: SHARED_GROUP, first: 0, count: 1, reach: null };
			for (const tile of terrain.tiles) {
				const { key } = tile;
				builder.addRef(key, { ...whole, kind: ContentKind.TerrainHeights, blob: tile.heights });
				builder.extend(key, tile.bounds);
				if (tile.surface !== null) {
					builder.addRef(key, { ...whole, kind: ContentKind.TerrainSurface, blob: tile.surface });
				}
				if (tile.splat !== null) {
					builder.addRef(key, { ...whole, kind: ContentKind.TerrainSplat, blob: tile.splat });
				}
			}
		}
		timer.end('terrain');
		// #endregion

		// #region environments and water
		// independent; only water interns geometries, so ids stay deterministic
		const [environments, water] = await Promise.all([
			planEnvironments(
				context,
				scene.partition?.levels ?? [],
				defaultSceneStates(scene.sceneStates, scene.game),
				entities.chunkVolumes,
				[...entities.placedVolumes, ...entities.dynamicVolumes],
				cache,
			),
			planWater(context, {
				sceneWater: entities.sceneWater,
				includes: (tag, x, z) => scene.subset.includesEntity(tag, x, z),
				subset: scene.subset.info !== null,
				geometry: (hash) => {
					const id = content.geometries.intern(hash, scene.pathOf);
					// water is resident, so its meshes go to the common archive
					content.uses.noteGeometry(id, null);
					return id;
				},
				syntheticGeometry: (mesh) => {
					const id = content.geometries.internSynthetic(mesh);
					content.uses.noteGeometry(id, null);
					return id;
				},
				volumes: entities.waterVolumes,
				scriptLevels: entities.scriptWater.levels,
				placeSector: (rect) =>
					tileAt(scene.grid, scene.grid.shardLevel, (rect.minX + rect.maxX) / 2, (rect.minZ + rect.maxZ) / 2),
			}),
		]);
		// volume surface decals (`WaterVolumeManagerConfig.decalPrefab`) ride their volume's surface as resident
		// global rows using the volume's own polygon mesh, raised 1 cm above the water surface
		for (const decal of water.volumeDecals) {
			const material = content.materials.internObject(decal.material);
			const chain = content.chains.intern([chainDraw({ geometry: decal.geometry, material, minSquared: 0 })]);
			const y = decal.y + WATER_VOLUME_DECAL_Y_OFFSET;
			const matrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, y, 0, 1]);
			const bounds = {
				center: [(decal.minX + decal.maxX) / 2, y, (decal.minZ + decal.maxZ) / 2] as [number, number, number],
				extents: [(decal.maxX - decal.minX) / 2, 0, (decal.maxZ - decal.minZ) / 2] as [
					number,
					number,
					number,
				],
			};
			content.collector.addGlobal({
				tag: decal.levelTag,
				condition: null,
				row: {
					chain,
					matrix,
					bounds,
					entityId: content.nextSyntheticId(decal.levelTag),
					floatsOn: decal.volumeId,
				},
				name: `water volume decal ${decal.volumeId}`,
				file: -1,
			});
			content.uses.note(chain, null);
		}
		timer.end('environments and water');
		// gating order fixes condition and group ids: environments, water, lights, then the scene states they need
		gateEnvironments(environments, controls);
		gateWater(
			water,
			controls,
			entities.waterDrivers,
			await loadWaterDrains(context.world, entities.waterVolumes.volumes),
		);
		const lights = content.lights.finish(
			(levelTag, sources) => controls.groupOfSources(levelTag, sources),
			(levelTag, visibility) => controls.groupOf(levelTag, visibility),
		);
		content.count('lights', lights.lights.length);
		for (const [reason, count] of Object.entries(content.lights.skipped)) {
			content.count(`lightsSkipped ${reason}`, count);
		}
		const reflectionProbes = await planReflectionProbes(content.reflectionProbes, {
			resolver: await context.resolver(),
			groupOf: (levelTag, sources) => controls.groupOfSources(levelTag, sources),
			placeAt: (x, z) => tileAt(scene.grid, scene.grid.shardLevel, x, z),
		});
		content.count('reflectionProbes', reflectionProbes.entries.length);
		for (const [reason, count] of Object.entries(reflectionProbes.skipped)) {
			content.count(`reflectionProbesSkipped ${reason}`, count);
		}
		addSceneStateControls(controls, scene);
		// every hash has its path by now; the tables are the largest thing the later phases would carry
		if (session === null) {
			context.world.releasePathTables();
		}
		// #endregion

		// #region irradiance
		const stateIndices = new Map(scene.sceneStates.map(({ index, name }) => [name, index]));
		const irradiance = await packIrradiance(context.vfs, store, cache, {
			scene: scene.id,
			includes: (x, z) =>
				scene.subset.info === null ||
				scene.subset.includesTile(tileAt(scene.grid, scene.grid.cellLevel, x, z)),
			groupOf: (names) => {
				if (names.length === 0) {
					return SHARED_GROUP;
				}
				const condition = sceneStateBakeCondition(names, (name) => stateIndices.get(name));
				return condition === null ? null : controls.group(0, controls.condition(condition));
			},
		});
		const irradianceRegions = await packIrradianceRegions(context.vfs, store, {
			scene: scene.id,
			rooms: entities.cabinRooms,
		});
		timer.end('irradiance');
		// #endregion

		// #region instances
		// spooled, so a failed pack leaves nothing outside the package's own entries
		const debugLog = await DebugLog.create(join(spool, 'instances.jsonl'));
		const chainOrder = content.chains.canonicalOrder({
			geometry: (id) => content.geometries.keyOf(id),
			material: (id) => content.materials.keyOf(id),
			particles: (id) => content.particles.keyOf(id),
		});
		const cloth = await packCloth(context, store, entities.clothGroups, {
			stem: layout.assets.stem(null),
			zstdLevel: options.zstdLevel,
		});
		const instances = await packInstances({ store, layout, builder, debugLog }, content.collector, {
			grid: scene.grid,
			chainHashes: chainOrder.hashes,
			volumes: new Map(water.table.volumes.map(({ entityId }, i) => [entityId, i])),
			cloths: cloth.clothIndexByHash,
		});
		await debugLog.close();
		content.collector.releaseRows();
		timer.end('instances');
		// #endregion

		// #region assets
		/** textures the tables reference outside materials, one list per table */
		const extraTextures: PlacedTexture[][] = [
			environments.textures.map((ref) => ({ ref, place: null })),
			water.textures,
			reflectionProbes.textures,
			cloth.windNoiseTexture === null ? [] : [{ ref: cloth.windNoiseTexture, place: null }],
		];
		let conversion: AssetConversion | null = null;
		let assetTables: Pick<
			AssetConversion,
			| 'geometries'
			| 'materials'
			| 'geometryIds'
			| 'materialIds'
			| 'geometryRefs'
			| 'materialRefs'
			| 'textures'
			| 'extraTextureIds'
		>;
		if (options.convertAssets) {
			const places = content.uses.resolve(
				content.chains.chains,
				content.geometries.assets.length,
				content.materials.assets.length,
			);
			const pool = await getPool();
			conversion = await convertAssets({
				resolver: await context.resolver(),
				store,
				pool,
				cache,
				geometries: content.geometries.assets,
				materials: content.materials.assets,
				materialOverrides: content.materialOverrides,
				chains: content.chains.chains,
				places,
				extraTextures,
				archives: layout.assets,
				geometryZstdLevel: options.zstdLevel,
				textureZstdLevel: options.textureZstdLevel,
				maxTextureSize: options.maxTextureSize ?? null,
				materialConcurrency: MATERIAL_CONCURRENCY,
				log: options.log,
			});
			assetTables = conversion;
			timer.adopt(conversion.stats.timings);
		} else {
			assetTables = pendingAssets(content.geometries.assets, content.materials.assets, extraTextures);
			timer.end('assets');
		}
		// #endregion

		const states = await buildSceneStates(context.world, scene, {
			controls,
			collector: content.collector,
			environments: environments.levels,
			progressions,
			placements: entities.placements,
		});
		timer.end('states');

		// #region write
		const [environmentTextureIds, waterTextureIds, reflectionProbeTextureIds, clothTextureIds] =
			assetTables.extraTextureIds;
		const clothTable = finishCloth(cloth, clothTextureIds);
		const environmentTable = finishEnvironments(environments, environmentTextureIds);
		indexEnvironmentControls(environmentTable, states.controlIndex);
		const waterTable = finishWater(water, waterTextureIds);
		for (const surface of waterTable.surfaces) {
			surface.geometry = assetTables.geometryIds[surface.geometry];
		}
		indexWaterControls(waterTable, states.controlIndex);
		const reflectionProbesTable = finishReflectionProbes(reflectionProbes, reflectionProbeTextureIds);
		let fireSeed: FireSeedInfo | null = null;
		if (entities.fireSeed !== null) {
			const control = states.controlIndex.get(entities.fireSeed.control);
			if (control === undefined) {
				throw new Error(`fire seed control ${entities.fireSeed.control} isn't among the package's controls`);
			}
			fireSeed = { control, radii: entities.fireSeed.radii };
		}
		const tree = builder.build(
			(key) => (scene.grid.rootSize / 2 ** key.level) * ERROR_PER_EDGE,
			instances.global,
		);
		const { particles: particlesTable, luts } = content.particles.finish();
		const remappedChains: typeof chainOrder.chains = [];
		for (const chain of chainOrder.chains) {
			const draws = chain.draws.map((draw) =>
				Object.assign({}, draw, {
					geometry: assetTables.geometryIds[draw.geometry],
					material: draw.material === null ? null : assetTables.materialIds[draw.material],
				}),
			);
			remappedChains.push(Object.assign({}, chain, { draws }));
		}
		// a new table is one more member here
		const members: CoreMember[] = [
			{ path: CORE_PATHS.tree, data: encodeTree(tree) },
			{ path: CORE_PATHS.chains, data: encodeChains(remappedChains) },
			{ path: CORE_PATHS.geometries, data: binaryTable(encodeGeometryTable(assetTables.geometries)) },
			{ path: CORE_PATHS.materials, data: jsonTable(assetTables.materials satisfies MaterialTable) },
			{
				path: CORE_PATHS.textures,
				data: binaryTable(encodeTextureTable(assetTables.textures.samplers, assetTables.textures.entries)),
			},
			{ path: CORE_PATHS.water, data: jsonTable(waterTable) },
			{ path: CORE_PATHS.lights, data: binaryTable(encodeLightsTable(lights)) },
			{
				path: CORE_PATHS.reflectionProbes,
				data: binaryTable(encodeReflectionProbesTable(reflectionProbesTable)),
			},
			{ path: CORE_PATHS.luts, data: binaryTable(encodeLutsTable(luts)) },
			{ path: CORE_PATHS.particles, data: jsonTable(particlesTable) },
			{ path: CORE_PATHS.environment, data: jsonTable(environmentTable) },
			{
				path: CORE_PATHS.irradiance,
				data: encodeIrradianceTable(
					irradiance?.table ?? {
						keys: new Uint32Array(),
						blobs: new Uint32Array(),
						groups: new Uint32Array(),
					},
				),
			},
			...(clothTable.cloths.length > 0
				? [{ path: CORE_PATHS.cloth, data: binaryTable(encodeClothTable(clothTable)) }]
				: []),
			...(instances.assemblies.assemblies.length > 0
				? [{ path: CORE_PATHS.assemblies, data: binaryTable(encodeAssembliesTable(instances.assemblies)) }]
				: []),
		];
		const written = await writePackage(
			{ store, layout, dir: stage, previous },
			{
				format: PACKAGE_FORMAT,
				version: PACKAGE_VERSION,
				minReaderVersion: PACKAGE_VERSION,
				features: options.maxTextureSize ? ['lite-textures'] : [],
				requiredFeatures: [],
				source: scene.source,
				scene: { id: scene.id, name: scene.names.get(scene.id) ?? null },
				subset: scene.subset.info,
				maxTextureSize: options.maxTextureSize ?? null,
				tree: scene.grid,
				terrain:
					scene.terrain === null || terrain === null
						? null
						: { ...scene.terrain.info, levels: terrain.levels, splat: terrain.splat },
				levels: states.levels,
				states: {
					categories: states.categories,
					controls: states.controls,
					conditionalSets: states.conditionalSets,
					groups: states.groups,
					streamAreas: states.streamAreas,
					missions: states.missions,
					mainStory: states.mainStory,
				},
				irradianceRegions,
				fireSeed,
				...(entities.places.length > 0 ? { places: entities.places } : {}),
			},
			members,
		);
		timer.end('write');
		// #endregion

		// #region debug
		// a new debug output is one more file here
		const debugFiles: DebugFile[] = [
			{ name: 'environments.json', value: { levels: environments.debug, problems: environments.problems } },
			{ name: 'water.json', value: water.debug },
			{ name: 'unsupported-interactives.json', value: entities.unsupported },
			{ name: 'unsupported-prefabs.json', value: content.unsupportedPrefabs },
			{ name: STAND_INS_FILE, value: content.standInReports() },
			{ name: 'gaps.json', value: content.diagnostics.summary() },
			{ name: 'skipped-entities.json', value: content.skipped.rows() },
			{
				name: 'assets.json',
				value: {
					geometries: assetRows(assetTables.geometryRefs, conversion?.debug.geometries),
					materials: assetRows(assetTables.materialRefs, conversion?.debug.materials),
					textures: conversion?.debug.textures ?? [],
				},
			},
			{ name: 'chunk-files.json', value: scene.files.map((file) => file.name) },
		];
		if (terrain !== null && terrain.debug !== null) {
			debugFiles.push({ name: 'terrain.json', value: terrain.debug });
		}
		await writeDebug(stage, debugFiles, debugLog.path);
		timer.end('debug');
		// #endregion

		await rm(spool, { recursive: true, force: true });
		await swapIn(stage, options.outDir);
		// after the swap: the cache keeps blobs only for roots whose package exists.
		// --no-assets leaves the existing root untouched so it doesn't sweep cached asset blobs.
		// in a multi-scene session, roots are recorded here and swept once when the session closes.
		let cacheReport: ReturnType<PackCache['report']> | null = null;
		if (cache !== null) {
			if (!options.convertAssets) {
				cacheReport = cache.report();
			} else if (session !== null) {
				cache.recordRoot(options.publishedDir ?? options.outDir, store.hashes());
				session.markRootRecorded();
				cacheReport = cache.report();
			} else {
				cacheReport = await cache.finish(options.outDir, store.hashes());
			}
		}
		if (cacheReport !== null && session === null) {
			timer.end('cache sweep');
		}

		const { rows } = instances;
		const { chains } = content.chains;
		return {
			outDir: options.outDir,
			timings: timer.timings,
			entities: content.counts,
			instances: rows,
			chains: {
				count: chains.length,
				draws: chains.reduce((sum, chain) => sum + chain.draws.length, 0),
				instancesPerChain: (rows.detail + rows.hlod + rows.global) / Math.max(1, chains.length),
			},
			assets: {
				geometries: assetTables.geometries.length,
				materials: assetTables.materials.entries.length,
				textures: assetTables.textures.entries.length,
				shaders: conversion?.stats.shaders ?? 0,
				unresolvedPaths: [...assetTables.geometryRefs, ...assetTables.materialRefs].filter(
					(asset) => asset.path === null,
				).length,
				ready: {
					geometries: ready(assetTables.geometries),
					materials: ready(assetTables.materials.entries),
					textures: ready(assetTables.textures.entries),
				},
			},
			conversion: conversion?.stats ?? null,
			environments: {
				posts: environments.posts.length,
				textures: environments.textures.length,
				levels: environments.debug,
				problems: environments.problems.length,
			},
			water: {
				surfaces: water.debug.surfaces,
				volumes: water.debug.volumes,
				configs: water.table.configs.length,
				global: water.debug.global,
				sectors: water.debug.sectors,
				textures: water.textures.length,
				errors: water.debug.errors.length,
			},
			terrain:
				terrain?.debug == null
					? null
					: {
							tiles: terrain.debug.tiles,
							withoutSurface: terrain.debug.withoutSurface.length,
							leavesWithoutSplat: terrain.debug.leavesWithoutSplat.length,
							orphanPages: terrain.debug.orphanPages.length,
							layerProblem: terrain.debug.layerProblem,
						},
			hlod: {
				clusters: instances.hlodClusters,
				tierCounts: instances.tierCounts,
				nameMatchesPosition: entities.hlodNameMatches / Math.max(1, instances.hlodClusters),
				grid: {
					cellSize: scene.hlod.cellSize,
					origin: scene.hlod.origin,
					aligned: scene.hlod.aligned,
					agreement: scene.hlod.agreement,
				},
			},
			irradiance: irradiance?.report ?? null,
			tree: treeTotals(tree),
			blobs: blobTotals(store),
			coreMembers: written.coreMembers,
			cache: cacheReport,
			archives: written.archives,
			totalBytes: written.archives.reduce((sum, archive) => sum + archive.size, 0),
			// maxRSS is in KiB
			peakRss: process.resourceUsage().maxRSS * 1024,
		};
	} finally {
		await closeOwnedPool();
		// gone after a successful swap; a failed pack leaves the previous package untouched
		await rm(stage, { recursive: true, force: true });
		if (session === null) {
			await cache?.close();
		}
	}
};
