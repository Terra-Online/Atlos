import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { FormatError } from '@atlos/endfield-formats/binary/binary-reader';
import { parsePe } from '@atlos/endfield-formats/binary/pe';
import { MemoryPackReader, MemoryPackSchema } from '@atlos/endfield-formats/endfield/memory-pack';
import { Il2CppMetadata } from '@atlos/endfield-formats/il2cpp/metadata';
import { Il2CppRuntime } from '@atlos/endfield-formats/il2cpp/registration';

import { AssetResolver } from './assets/assets.ts';
import { builtinResources } from './assets/builtin-resources.ts';
import { decodeKeys, DEFAULT_CONFIG_PATH, loadConfig, type Keys, type LocalConfig } from './config.ts';
import { Vfs } from './vfs.ts';
import { WorldIndex } from './world-index.ts';

/** shared state for commands that read the install */
export interface Context {
	config: LocalConfig;
	keys: Keys;
	vfs: Vfs;
	world: WorldIndex;
	/** @returns the asset resolver over the bundle manifest, built on first use */
	resolver(): Promise<AssetResolver>;
	/**
	 * @returns a decoder for MemoryPack game data, its schema read from the install's IL2CPP metadata and
	 *   GameAssembly on first use
	 */
	memoryPack(): Promise<MemoryPackReader>;
	/**
	 * drops the cached {@link memoryPack} reader, whose schema holds GameAssembly and the IL2CPP metadata (≈380
	 * MB); a later call reads them again
	 */
	releaseMemoryPack(): void;
}

/**
 * @param gameData the install's `Endfield_Data` directory
 * @param world its world index, for the string pool
 * @returns a MemoryPack reader with the build's schema
 * @throws {FormatError} if the metadata or binary don't have the expected shape
 */
const loadMemoryPack = async (gameData: string, world: WorldIndex): Promise<MemoryPackReader> => {
	const [metadata, image, pool] = await Promise.all([
		readFile(join(gameData, 'il2cpp_data', 'Metadata', 'global-metadata.dat')),
		readFile(join(gameData, '..', 'GameAssembly.dll')),
		world.stringPool(),
	]);
	const schema = new MemoryPackSchema(new Il2CppRuntime(new Il2CppMetadata(metadata), parsePe(image)));
	return new MemoryPackReader(schema, (id) => {
		try {
			return pool.get(id);
		} catch (error) {
			if (error instanceof FormatError) {
				return undefined;
			}
			throw error;
		}
	});
};

/** The caller owns the VFS until it closes context.vfs, including on failure. */
export const openContext = async (configPath?: string): Promise<Context> => {
	const config = await loadConfig(configPath ?? DEFAULT_CONFIG_PATH);
	const keys = decodeKeys(config.keys);
	const vfs = new Vfs(config.gameData, keys.vfsKey);
	const world = new WorldIndex(vfs, config.dynamicModel);
	let resolver: Promise<AssetResolver> | undefined;
	let memoryPack: Promise<MemoryPackReader> | undefined;
	return {
		config,
		keys,
		vfs,
		world,
		resolver: () => {
			resolver ??= world
				.manifest()
				.then((manifest) => new AssetResolver({ vfs, keys }, manifest, builtinResources(world)));
			return resolver;
		},
		memoryPack: () => {
			memoryPack ??= loadMemoryPack(config.gameData, world);
			return memoryPack;
		},
		releaseMemoryPack: () => {
			memoryPack = undefined;
		},
	};
};

/**
 * loads the local config, opens the VFS, runs `fn` and closes file handles afterwards
 *
 * @param configPath local config file
 * @param fn work to do
 * @returns whatever `fn` returns
 */
export const withContext = async <T>(
	configPath: string | undefined,
	fn: (context: Context) => Promise<T>,
): Promise<T> => {
	const context = await openContext(configPath);
	try {
		return await fn(context);
	} finally {
		await context.vfs.close();
	}
};
