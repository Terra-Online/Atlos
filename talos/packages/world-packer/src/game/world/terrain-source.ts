import {
	parseTerrainPath,
	readTerrainSplatIndex,
	readTerrainSurfacesData,
	TERRAIN_SPLAT_CELL,
	type TerrainLayer,
	type TerrainLayerRole,
	type TerrainSurfacesData,
	type TerrainTileChannel,
	type TerrainTileKey,
} from '@atlos/endfield-formats/hg/terrain';
import { UnityClass } from '@atlos/endfield-formats/unity/serialized-file';
import { loadTexture } from '@atlos/endfield-install/assets/asset-decode';
import type { Context } from '@atlos/endfield-install/context';
import { compareStrings } from '@atlos/endfield-install/util/compare';
import { VfsGroup, type Vfs, type VfsFile } from '@atlos/endfield-install/vfs';

/** one terrain tile's files */
export interface TerrainTileFiles {
	key: TerrainTileKey;
	/** the `_H` height page */
	file: VfsFile;
	/** the other channels the tile has */
	channels: Partial<Record<Exclude<TerrainTileChannel, 'H'>, VfsFile>>;
}

/** a scene's terrain files */
export interface TerrainSceneIndex {
	scene: string;
	/** every tile with a height page, keyed `level/x/z` */
	tiles: Map<string, TerrainTileFiles>;
	/** layer texture files by role and texture index */
	layers: Record<TerrainLayerRole, Map<number, VfsFile>>;
	/** finest level present */
	leafLevel: number;
	/** channel pages of tiles without a height page, as `level/x/z channel`; no tile carries them */
	orphanPages: string[];
}

/**
 * @param vfs mounted VFS
 * @returns every scene with terrain, by name
 */
export const indexTerrain = async (vfs: Vfs): Promise<Map<string, TerrainSceneIndex>> => {
	const group = await vfs.group(VfsGroup.Terrain);
	const scenes = new Map<string, TerrainSceneIndex>();
	// a tile's channels arrive in any order, so they're gathered before tiles without heights are set aside
	const channels = new Map<TerrainSceneIndex, Map<string, TerrainTileFiles['channels']>>();
	for (const entry of group.catalog) {
		const path = parseTerrainPath(entry.name);
		if (path === undefined) {
			continue;
		}
		const scene = scenes.getOrInsertComputed(path.scene, () => {
			const created: TerrainSceneIndex = {
				scene: path.scene,
				tiles: new Map(),
				layers: { D: new Map(), N: new Map(), C: new Map() },
				leafLevel: 0,
				orphanPages: [],
			};
			channels.set(created, new Map());
			return created;
		});
		switch (path.kind) {
			case 'tile': {
				const key = { level: path.level, x: path.x, z: path.z };
				const id = `${key.level}/${key.x}/${key.z}`;
				const file = group.file(entry);
				if (path.channel === 'H') {
					scene.tiles.set(id, { key, file, channels: {} });
					scene.leafLevel = Math.max(scene.leafLevel, key.level);
					break;
				}
				const sceneChannels = channels.get(scene)!;
				sceneChannels.getOrInsertComputed(id, () => ({}))[path.channel] = file;
				break;
			}
			case 'layer': {
				scene.layers[path.role].set(path.index, group.file(entry));
				break;
			}
		}
	}
	for (const [scene, sceneChannels] of channels) {
		for (const [id, tile] of scene.tiles) {
			tile.channels = sceneChannels.get(id) ?? {};
		}
		for (const [id, pages] of sceneChannels) {
			if (!scene.tiles.has(id)) {
				scene.orphanPages.push(...Object.keys(pages).map((channel) => `${id} ${channel}`));
			}
		}
		scene.orphanPages.sort();
	}
	// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
	return new Map([...scenes].sort(([a], [b]) => compareStrings(a, b)));
};

/** @returns the asset folder of a scene's terrain */
const terrainAssetDir = (scene: string): string => `assets/beyond/dynamicassets/scenes/pc/${scene}/terrain/`;

/** @returns the asset path of a scene's `HGTerrainSurfacesData` */
const terrainSurfacesAssetPath = (scene: string): string =>
	`${terrainAssetDir(scene)}hgterrainsurfacesdata.asset`;

/** where a scene's splat index map lives */
export interface TerrainSplatIndexSource {
	/** asset path */
	path: string;
	/** manifest index of the bundle holding it */
	bundleIndex: number;
	/** the bundle's data md5, which changes with the map */
	bundleMd5: string;
}

/**
 * finds a scene's splat index map (`terrain/splatindexmap.tga`) without reading it. finding its path hash
 * scans the StringPathHash tables (about a second)
 *
 * @param context world index and asset resolver
 * @param scene streaming scene
 * @returns its bundle, or `undefined` if the scene has no map
 */
export const findTerrainSplatIndex = async (
	context: Pick<Context, 'world' | 'resolver'>,
	scene: string,
): Promise<TerrainSplatIndexSource | undefined> => {
	const path = `${terrainAssetDir(scene)}splatindexmap.tga`;
	const [hash] = await context.world.hashesOf(path);
	if (hash === undefined) {
		return undefined;
	}
	const resolver = await context.resolver();
	const asset = resolver.manifest.findAssets(hash)[0];
	if (asset === undefined) {
		return undefined;
	}
	return { path, bundleIndex: asset.bundleIndex, bundleMd5: await resolver.bundleMd5(asset.bundleIndex) };
};

/**
 * reads a scene's splat index map
 *
 * @param context asset resolver
 * @param surface the scene's terrain, with its layers
 * @param source the map, from {@link findTerrainSplatIndex}
 * @returns 4 layer ordinals per 8 m cell (see `readTerrainSplatIndex`)
 * @throws {Error} if the map can't be decoded or doesn't fit the terrain
 */
export const loadTerrainSplatIndex = async (
	context: Pick<Context, 'resolver'>,
	surface: TerrainSurfacesData & { layers: TerrainLayer[] },
	source: TerrainSplatIndexSource,
): Promise<Uint8Array> => {
	const wanted = source.path;
	const resolver = await context.resolver();
	const [ref] = await resolver.findInBundle(
		source.bundleIndex,
		`${wanted}##splatindexmap`,
		UnityClass.Texture2D,
	);
	if (ref === undefined) {
		throw new Error(`${wanted}'s bundle has no splat index Texture2D`);
	}
	const texture = await loadTexture(resolver, ref);
	const side = surface.terrainSize / TERRAIN_SPLAT_CELL;
	if (texture.format.name !== 'RGBA32' || texture.width !== side || texture.height !== side) {
		throw new Error(
			`${wanted} is ${texture.width}×${texture.height} ${texture.format.name}, expected ${side}² RGBA32`,
		);
	}
	return readTerrainSplatIndex(texture.levels[0], side, surface.layers.length);
};

/**
 * reads a scene's terrain parameters (position, height scale, size, node table) from its
 * `HGTerrainSurfacesData` MonoBehaviour. finding the asset's path hash scans the StringPathHash tables (about
 * a second)
 *
 * @param context world index and asset resolver
 * @param scene streaming scene
 * @returns the surface, or `undefined` if the scene has no such asset
 * @throws {Error} if the asset's bundle doesn't hold the MonoBehaviour
 */
export const loadTerrainSurfacesData = async (
	context: Pick<Context, 'world' | 'resolver'>,
	scene: string,
): Promise<TerrainSurfacesData | undefined> => {
	const wanted = terrainSurfacesAssetPath(scene);
	const [hash] = await context.world.hashesOf(wanted);
	if (hash === undefined) {
		return undefined;
	}
	const resolver = await context.resolver();
	const asset = resolver.manifest.findAssets(hash)[0];
	if (asset === undefined) {
		return undefined;
	}
	const [ref] = await resolver.findInBundle(
		asset.bundleIndex,
		`${wanted}##hgterrainsurfacesdata`,
		UnityClass.MonoBehaviour,
	);
	if (ref === undefined) {
		throw new Error(`${wanted}'s bundle has no HGTerrainSurfacesData MonoBehaviour`);
	}
	return readTerrainSurfacesData(await resolver.read(ref));
};
