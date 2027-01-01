import { AsyncLocalStorage } from 'node:async_hooks';

import { FormatError } from '3d-data-builder/formats/binary/binary-reader';
import type { UnityBundle } from '3d-data-builder/formats/hg/bundle';
import type { BundleManifest } from '3d-data-builder/formats/hg/bundle-manifest';
import { type ObjectInfo, UnityClass } from '3d-data-builder/formats/unity/serialized-file';
import type { TypeTreeObject } from '3d-data-builder/formats/unity/type-tree';
import type { PPtr, StreamingInfo } from '3d-data-builder/formats/unity/values';

import { unique } from '@mary-ext/array-fns';

import {
	archiveFileName,
	BUNDLE_PREFIX,
	type BundleAssetFile,
	type ContainerEntry,
	bundlePath,
	findBundleFile,
	openAssetFiles,
	openBundle,
} from '../bundles.ts';
import type { Keys } from '../config.ts';
import { compareNumbers } from '../util/compare.ts';
import type { Vfs } from '../vfs.ts';

// resolves external CAB and .resS files within the referencing bundle's dependency closure, caching each
// location found. reference rules: docs/game-data/assets.md#how-a-reference-reaches-an-object.

// #region types

/** an object located in a bundle */
export interface ObjectRef {
	/** manifest bundle index */
	bundleIndex: number;
	file: BundleAssetFile;
	info: ObjectInfo;
}

/**
 * @param ref an object
 * @returns a stable identity: `CAB-<hex>:<path id>`
 */
export const objectKey = (ref: ObjectRef): string => `${ref.file.node.path}:${ref.info.pathId}`;

/**
 * finds a bundled object that stands in for one in Unity's built-in files, which ship in the player
 *
 * @param resolver the resolver asking
 * @param file the built-in file's lowercase path, e.g. `library/unity default resources`
 * @param pathId the object's path id in it
 * @returns the bundled equivalent, or `null` if there's none
 */
export type BuiltinLookup = (
	resolver: AssetResolver,
	file: string,
	pathId: bigint,
) => Promise<ObjectRef | null>;

/** where an object lives, without holding its bundle open; see {@link AssetResolver.objectIn} */
export interface ObjectLocator {
	/** manifest bundle index */
	bundleIndex: number;
	/** SerializedFile name, `CAB-<hex>` */
	file: string;
	pathId: bigint;
}

/**
 * @param ref an object
 * @returns its locator
 */
export const locateObject = (ref: ObjectRef): ObjectLocator => ({
	bundleIndex: ref.bundleIndex,
	file: ref.file.node.path,
	pathId: ref.info.pathId,
});

/** an object identified by its key and locator, without holding its bundle open */
export interface LocatedObject {
	key: string;
	locator: ObjectLocator;
}

/**
 * @param ref an object
 * @returns its key and locator
 */
export const locatedObject = (ref: ObjectRef): LocatedObject => ({
	key: objectKey(ref),
	locator: locateObject(ref),
});

/** a game asset as InitChunkData names it */
export interface AssetRef {
	/** StringPathHash key */
	hash: bigint;
	/** the path behind the hash (`<container>.fbx##<subasset>`, `.mesh`, `.mat`, …), or `null` if unknown */
	path: string | null;
	/** exact prefab dependency; bypasses path lookup when the asset was reached through a PPtr */
	locator?: ObjectLocator;
}

// #endregion

/** the bundles touched on behalf of the current {@link recordBundleReads} call */
const bundleReads = new AsyncLocalStorage<Set<number>>();

/**
 * runs `work`, noting every bundle an {@link AssetResolver} opens or reads for it, including bundles whose
 * directories were searched. concurrent calls keep separate records
 *
 * @param work reads through any resolver
 * @returns its result and the manifest indices of the bundles it touched, ascending
 */
export const recordBundleReads = async <T>(
	work: () => Promise<T>,
): Promise<{ result: T; bundles: number[] }> => {
	const bundles = new Set<number>();
	const result = await bundleReads.run(bundles, work);
	// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
	return { result, bundles: [...bundles].sort(compareNumbers) };
};

/** how many opened bundles (directory + a few decoded blocks each) stay cached */
const BUNDLE_CACHE_SIZE = 192;
/** how many bundles' SerializedFiles (metadata, plus small files read whole) stay cached */
const FILE_CACHE_SIZE = 96;

const CLASS_NAMES = new Map<number, string>(Object.entries(UnityClass).map(([name, id]) => [id, name]));

/** matches a Unity class id against a required class id or predicate */
export type ClassMatcher = number | ((classId: number) => boolean);

const matchesClass = (actual: number, matcher: ClassMatcher): boolean =>
	typeof matcher === 'function' ? matcher(actual) : actual === matcher;

const classMatcherLabel = (matcher: ClassMatcher): string =>
	typeof matcher === 'function' ? 'matching' : (CLASS_NAMES.get(matcher) ?? `class ${matcher}`);

/** @returns the manifest's bundle name, e.g. `main/<hex>.ab`, for any form {@link bundlePath} accepts */
const manifestBundleName = (name: string): string => bundlePath(name).slice(BUNDLE_PREFIX.length);

/** strips a `.resS`/`.resource` suffix so stream files map onto their CAB */
const cabOf = (fileName: string): string => {
	const dot = fileName.indexOf('.');
	return dot < 0 ? fileName : fileName.slice(0, dot);
};

/**
 * @returns whether a PPtr targets the bundle holding `file`; malformed pointers count, so resolving them
 *   throws
 */
const inBundle = (file: BundleAssetFile, pptr: PPtr): boolean => {
	if (pptr.fileId === 0) {
		return true;
	}
	const external = file.file.externals[pptr.fileId - 1];
	return external === undefined || file.bundle.node(archiveFileName(external.pathName)) !== undefined;
};

/** a small insertion-ordered LRU */
class LruCache<K, V> {
	readonly #limit: number;
	readonly #map = new Map<K, V>();

	constructor(limit: number) {
		this.#limit = limit;
	}

	get(key: K): V | undefined {
		const value = this.#map.get(key);
		if (value !== undefined) {
			this.#map.delete(key);
			this.#map.set(key, value);
		}
		return value;
	}

	getOrInsertComputed(key: K, compute: (key: K) => V): V {
		let value = this.get(key);
		if (value === undefined) {
			value = compute(key);
			this.set(key, value);
		}
		return value;
	}

	delete(key: K): void {
		this.#map.delete(key);
	}

	set(key: K, value: V): void {
		this.#map.delete(key);
		this.#map.set(key, value);
		while (this.#map.size > this.#limit) {
			const oldest = this.#map.keys().next();
			if (oldest.done === true) {
				break;
			}
			this.#map.delete(oldest.value);
		}
	}
}

/** resolves objects, PPtrs and stream data across bundles; caches what it opens */
export class AssetResolver {
	readonly context: { vfs: Vfs; keys: Keys };
	readonly manifest: BundleManifest;
	readonly #bundles = new LruCache<number, Promise<UnityBundle>>(BUNDLE_CACHE_SIZE);
	readonly #files = new LruCache<number, Promise<BundleAssetFile[]>>(FILE_CACHE_SIZE);
	/** per bundle: lowercase container path → entries and their owning objects */
	readonly #containers = new LruCache<
		number,
		Promise<Map<string, { from: ObjectRef; entry: ContainerEntry }[]>>
	>(FILE_CACHE_SIZE);
	/** CAB name (without extension) → bundle index, for every bundle directory seen */
	readonly #cabs = new Map<string, number>();
	/** bundles whose directory has been registered in {@link #cabs} */
	readonly #scanned = new Set<number>();
	/** bundle catalog MD5s by manifest index */
	readonly #bundleMd5s = new Map<number, Promise<string>>();
	readonly #builtins: BuiltinLookup | undefined;

	/**
	 * @param context VFS and keys
	 * @param manifest the bundle manifest
	 * @param builtins finds bundled equivalents of objects in Unity's built-in files; without it, PPtrs into
	 *   them throw
	 */
	constructor(context: { vfs: Vfs; keys: Keys }, manifest: BundleManifest, builtins?: BuiltinLookup) {
		this.context = context;
		this.manifest = manifest;
		this.#builtins = builtins;
	}

	/**
	 * @param name a bundle hex id, `main/<hex>.ab` or a full logical path
	 * @returns the bundle's manifest index
	 * @throws {Error} if the manifest doesn't list it
	 */
	bundleIndex(name: string): number {
		const index = this.manifest.findBundle(manifestBundleName(name));
		if (index === undefined) {
			throw new Error(`bundle ${name} isn't in the manifest`);
		}
		return index;
	}

	/**
	 * @param index manifest bundle index
	 * @returns the md5 of the bundle's file, from the VFS catalog (nothing is read)
	 */
	bundleMd5(index: number): Promise<string> {
		return this.#bundleMd5s.getOrInsertComputed(
			index,
			async () => (await findBundleFile(this.context.vfs, this.manifest.bundleName(index))).entry.dataMd5,
		);
	}

	/**
	 * @param index manifest bundle index
	 * @returns the opened bundle (directory only)
	 */
	bundle(index: number): Promise<UnityBundle> {
		bundleReads.getStore()?.add(index);
		return this.#bundles.getOrInsertComputed(index, () => {
			const opened = openBundle(this.context, this.manifest.bundleName(index)).then((bundle) => {
				this.#register(index, bundle);
				return bundle;
			});
			// a failed open shouldn't stay cached
			opened.catch(() => this.#bundles.delete(index));
			return opened;
		});
	}

	/**
	 * @param index manifest bundle index
	 * @returns the bundle's SerializedFiles
	 */
	assetFiles(index: number): Promise<BundleAssetFile[]> {
		bundleReads.getStore()?.add(index);
		return this.#files.getOrInsertComputed(index, () => this.bundle(index).then(openAssetFiles));
	}

	/**
	 * @param index manifest bundle index
	 * @param pathId object path id
	 * @returns the object, from whichever of the bundle's SerializedFiles holds it
	 * @throws {Error} if none does
	 */
	async object(index: number, pathId: bigint): Promise<ObjectRef> {
		for (const file of await this.assetFiles(index)) {
			const info = file.file.objectsByPathId.get(pathId);
			if (info !== undefined) {
				return { bundleIndex: index, file, info };
			}
		}
		throw new Error(`${this.manifest.bundleName(index)} has no object with path id ${pathId}`);
	}

	/**
	 * @param index manifest bundle index
	 * @param fileName SerializedFile name, `CAB-<hex>`
	 * @param pathId object path id
	 * @returns the object
	 * @throws {Error} if the bundle has no such file or object
	 */
	async objectIn(index: number, fileName: string, pathId: bigint): Promise<ObjectRef> {
		const file = (await this.assetFiles(index)).find((candidate) => candidate.node.path === fileName);
		if (file === undefined) {
			throw new Error(`${fileName} isn't a SerializedFile of ${this.manifest.bundleName(index)}`);
		}
		const info = file.file.objectsByPathId.get(pathId);
		if (info === undefined) {
			throw new FormatError(`${fileName} has no object with path id ${pathId}`);
		}
		return { bundleIndex: index, file, info };
	}

	/**
	 * @param ref an object
	 * @returns its fields
	 */
	read(ref: ObjectRef): Promise<TypeTreeObject> {
		return ref.file.read(ref.info);
	}

	/**
	 * finds the bundle holding a CAB, searching the dependency closure of `near` when it hasn't been seen
	 *
	 * @param cab CAB name, with or without a `.resS`-style extension
	 * @param near index of the bundle that references it
	 * @returns the holding bundle's index
	 * @throws {Error} if no bundle of the closure holds it
	 */
	async bundleOfCab(cab: string, near: number): Promise<number> {
		const key = cabOf(cab);
		const known = this.#cabs.get(key);
		if (known !== undefined) {
			return known;
		}
		// Diagnostics are persisted in scene packages. A warm scan must describe the same closure.
		const { dependencies } = this.manifest.bundle(near);
		const candidates = [near, ...dependencies].filter((index) => !this.#scanned.has(index));
		const BATCH = 16;
		for (let i = 0; i < candidates.length; i += BATCH) {
			// oxlint-disable-next-line no-await-in-loop -- batches stop opening bundles once the CAB is found
			await Promise.all(candidates.slice(i, i + BATCH).map((index) => this.bundle(index)));
			const found = this.#cabs.get(key);
			if (found !== undefined) {
				return found;
			}
		}
		throw new Error(
			`${key} isn't in ${this.manifest.bundleName(near)} or its ${dependencies.length} dependencies`,
		);
	}

	/**
	 * @param from the object holding the PPtr
	 * @param pptr the pointer
	 * @returns the target, or `null` for a null PPtr
	 * @throws {Error} if the external file or object can't be found
	 */
	async resolve(from: ObjectRef, pptr: PPtr): Promise<ObjectRef | null> {
		if (pptr.pathId === 0n) {
			return null;
		}
		if (pptr.fileId === 0) {
			const info = from.file.file.objectsByPathId.get(pptr.pathId);
			if (info === undefined) {
				throw new FormatError(`${from.file.node.path} has no object with path id ${pptr.pathId}`);
			}
			return { bundleIndex: from.bundleIndex, file: from.file, info };
		}
		const external = from.file.file.externals[pptr.fileId - 1];
		if (external === undefined) {
			throw new FormatError(
				`PPtr file id ${pptr.fileId} is past ${from.file.file.externals.length} externals`,
			);
		}
		// Unity's built-in files (`library/unity default resources`, `resources/unity_builtin_extra`) ship in the
		// player, not in any bundle
		const path = external.pathName.toLowerCase();
		if (path.startsWith('library/') || path.startsWith('resources/')) {
			const substitute = await this.#builtins?.(this, path, pptr.pathId);
			if (substitute != null) {
				return substitute;
			}
			throw new FormatError(`PPtr into built-in ${external.pathName} (path id ${pptr.pathId})`);
		}
		const cab = archiveFileName(external.pathName);
		return this.objectIn(await this.bundleOfCab(cab, from.bundleIndex), cab, pptr.pathId);
	}

	/**
	 * reads out-of-line stream data, wherever its `.resS` lives
	 *
	 * @param from the object whose `m_StreamData` this is
	 * @param info the streaming info
	 * @returns the bytes, or `undefined` if the data is inline (empty path)
	 */
	async streamData(from: ObjectRef, info: StreamingInfo): Promise<Uint8Array | undefined> {
		if (info.path === '') {
			return undefined;
		}
		const name = archiveFileName(info.path);
		let bundle = from.file.bundle;
		let node = bundle.node(name);
		if (node === undefined) {
			bundle = await this.bundle(await this.bundleOfCab(name, from.bundleIndex));
			node = bundle.node(name);
		}
		if (node === undefined) {
			throw new Error(`stream file ${info.path} not found`);
		}
		return bundle.readNode(node, info.offset, info.offset + info.size);
	}

	/**
	 * finds the objects a draw's asset path names. paths are `<container path>` or, for sub-assets of an FBX,
	 * `<container path>##<sub-asset name>`; matching is case-insensitive, as the container stores lowercase.
	 *
	 * @param path asset path as StringPathHash spells it
	 * @param pathHash its StringPathHash key, to locate the bundle in the manifest
	 * @param classId only return objects matching this class (a {@link UnityClass} id or predicate)
	 * @returns matching objects; several when a sub-asset name is ambiguous
	 * @throws {Error} if the manifest doesn't know the hash
	 */
	async findAsset(path: string, pathHash: bigint, classId: ClassMatcher): Promise<ObjectRef[]> {
		const assets = this.manifest.findAssets(pathHash);
		if (assets.length === 0) {
			throw new Error(`${path} isn't in the bundle manifest`);
		}
		const bundles = unique(assets.map((asset) => asset.bundleIndex));
		const found = await Promise.all(bundles.map((index) => this.findInBundle(index, path, classId)));
		return found.flat();
	}

	/**
	 * like {@link findAsset}, but for an asset that must resolve to exactly one object
	 *
	 * @param asset hash and path
	 * @param classId the object's class (a {@link UnityClass} id or predicate)
	 * @returns the object
	 * @throws {Error} if the path is unknown, or not exactly one object matches
	 */
	async findUnique(asset: AssetRef, classId: ClassMatcher): Promise<ObjectRef> {
		if (asset.locator !== undefined) {
			const { bundleIndex, file, pathId } = asset.locator;
			const ref = await this.objectIn(bundleIndex, file, pathId);
			if (!matchesClass(ref.info.classId, classId)) {
				throw new FormatError(
					`prefab dependency has class ${ref.info.classId}, expected ${classMatcherLabel(classId)}`,
				);
			}
			return ref;
		}
		if (asset.path === null) {
			throw new Error(`hash isn't in StringPathHash`);
		}
		const refs = await this.findAsset(asset.path, asset.hash, classId);
		if (refs.length !== 1) {
			throw new Error(`${refs.length} ${classMatcherLabel(classId)} objects match the path`);
		}
		return refs[0];
	}

	/**
	 * like {@link findAsset}, within one known bundle
	 *
	 * @param index manifest bundle index
	 * @param path asset path, optionally with a `##<sub-asset>` suffix
	 * @param classId only return objects matching this class (a {@link UnityClass} id or predicate)
	 * @returns matching objects
	 */
	async findInBundle(index: number, path: string, classId: ClassMatcher): Promise<ObjectRef[]> {
		const [containerPath, subAsset] = path.toLowerCase().split('##');
		const entries = (await this.#container(index)).get(containerPath) ?? [];
		const matches = await Promise.all(
			entries.map(async ({ from, entry }) => {
				// preload ranges may include dependencies; only named sub-assets use them. a sub-asset ships in its
				// container's bundle, so preloads into other bundles are skipped without opening them
				const pointers =
					subAsset === undefined
						? [entry.asset]
						: [entry.asset, ...entry.preloads.filter((pointer) => inBundle(from.file, pointer))];
				return Promise.all(
					pointers.map(async (pointer) => {
						const ref = await this.resolve(from, pointer);
						if (ref === null || !matchesClass(ref.info.classId, classId)) {
							return null;
						}
						if (subAsset !== undefined && (await ref.file.peekName(ref.info))?.toLowerCase() !== subAsset) {
							return null;
						}
						return ref;
					}),
				);
			}),
		);
		const found = new Map<string, ObjectRef>();
		for (const ref of matches.flat()) {
			if (ref !== null) {
				found.set(objectKey(ref), ref);
			}
		}
		return [...found.values()];
	}

	/** @returns container entries with the owning file needed to resolve their pointers */
	#container(index: number): Promise<Map<string, { from: ObjectRef; entry: ContainerEntry }[]>> {
		return this.#containers.getOrInsertComputed(index, async () => {
			const byPath = new Map<string, { from: ObjectRef; entry: ContainerEntry }[]>();
			const files = await this.assetFiles(index);
			const perFile = await Promise.all(files.map((file) => file.assetBundles()));
			for (const [i, bundles] of perFile.entries()) {
				for (const bundle of bundles) {
					const from = { bundleIndex: index, file: files[i], info: bundle.info };
					for (const entry of bundle.container) {
						byPath.getOrInsertComputed(entry.path.toLowerCase(), () => []).push({ from, entry });
					}
				}
			}
			return byPath;
		});
	}

	#register(index: number, bundle: UnityBundle): void {
		this.#scanned.add(index);
		for (const node of bundle.nodes) {
			this.#cabs.set(cabOf(node.path), index);
		}
	}
}
