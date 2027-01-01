import { type DecodeJob, type DecodePool, type Decoded, type PackageSource, SharedBytes, buildTileTree, decodeData, openViewerPackage, pointPreview, pointViewKey } from '@endfield/noclip-viewer/offline';
import { createHash, hash, randomUUID } from 'node:crypto';
import { open, readFile, mkdir, mkdtemp, writeFile, rename, link, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants } from 'node:zlib';

import { viewState, writeJson } from './oem-release.ts';
import { chainHashMap } from '@endfield/noclip-format/instances';
import { CORE_ARCHIVE, CORE_BROTLI } from '@endfield/noclip-format/manifest';
import { isNavigation, matchesNavigation } from '@endfield/noclip-format/navigation';
import {
	companionStates,
	isCatalog,
	isCompanion,
	isPointView,
	validFocus,
	type Companion,
	type Catalog,
	type Point,
} from '@endfield/noclip-format/oem';
import { openTraversalPicksByIndex } from '@endfield/noclip-format/story';
import { isTerrainHole, TERRAIN_PAGE_SAMPLES, terrainHeight } from '@endfield/noclip-format/terrain';
import { tileAt, tileId } from '@endfield/noclip-format/tiles';

import { arrivalFraming } from '../game/arrival-view.ts';
import { writeClothPages } from '../game/cloth-pages.ts';
import { firstViewBlobs } from '../game/first-view.ts';

import { writeBoot } from './oem-boot.ts';
import { readCore } from './oem.ts';

/* oxlint-disable no-await-in-loop -- process in scene order to bound memory and checkpoint deterministic output */
export const summary =
	'bake every completed-profile point view into a new immutable release: oem-views <release> -o <releases> --cache <work-directory>';

/** command usage, available without opening the install */
export const usage =
	'usage: oem-views <release> -o <releases> --cache <work-directory> [--preview [--colours <directory>] [--surfaces <directory>] [--probes <directory>]] [--scenes map01,map02] [--subregions WL_1,WL_2] [--points <id>,<id>] [--rebuild] [--arrival-routes routes.json]';


const packageSource = (dir: string, scene: string) => {
	const handles = new Map<string, ReturnType<typeof open>>();
	const handle = (path: string) => {
		let pending = handles.get(path);
		if (!pending) {
			pending = open(join(dir, path), 'r');
			handles.set(path, pending);
		}
		return pending;
	};
	const source: PackageSource = {
		label: scene,
		async readFile(path) {
			return Uint8Array.from(await readFile(join(dir, path)));
		},
		readRanges(path, ranges, signal) {
			return Promise.all(ranges.map((range) => source.readRange(path, range, signal)));
		},
		async readRange(path, range, signal) {
			signal?.throwIfAborted();
			const file = await handle(path);
			if ((await file.stat()).size !== range.fileSize) {
				throw new Error(`archive size mismatch ${scene}/${path}`);
			}
			const bytes = new Uint8Array(range.length);
			let offset = 0;
			while (offset < bytes.length) {
				const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, range.offset + offset);
				if (bytesRead === 0) {
					throw new Error(`short archive read ${path}`);
				}
				offset += bytesRead;
			}
			return bytes;
		},
	};
	const close = async () => {
		for (const file of handles.values()) {
			await (await file).close();
		}
	};
	return { source, close };
};

export const run = async (args: string[], log = console.log): Promise<void> => {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			output: { type: 'string', short: 'o' },
			cache: { type: 'string' },
			preview: { type: 'boolean' },
			colours: { type: 'string' },
			surfaces: { type: 'string' },
			probes: { type: 'string' },
			scenes: { type: 'string' },
			subregions: { type: 'string' },
			points: { type: 'string' },
			rebuild: { type: 'boolean', default: false },
			'arrival-routes': { type: 'string' },
		},
	});
	if (
		positionals.length !== 1 ||
		!values.output ||
		!values.cache ||
		((values.colours || values.surfaces || values.probes) && !values.preview)
	) {
		throw new Error(summary);
	}
	const views = await prepareViews(
		{
			...values,
			root: positionals[0],
			output: values.output,
			cache: values.cache,
			arrivals: values['arrival-routes'],
			scenes: values.scenes?.split(','),
			points: values.points?.split(','),
			subregions: values.subregions?.split(','),
		},
		(event) => log(typeof event === 'string' ? event : JSON.stringify(event)),
	);
	if (views) await views.assemble();
};

interface ViewRequest {
	root: string;
	output: string;
	cache: string;
	arrivals?: string;
	preview?: boolean;
	rebuild?: boolean;
	colours?: string;
	surfaces?: string;
	probes?: string;
	scenes?: string[];
	points?: string[];
	subregions?: string[];
}
type ViewLog = (
	event:
		| string
		| {
				points: number;
				fallback: number;
				seconds: number;
				checkpointOnly?: boolean;
				scenes?: string[] | null;
				subregions?: string[] | null;
				release?: string;
				destination?: string;
		  },
) => void;

/** Resolve every pose before deciding whether the immutable preview needs assembly. */
export const prepareViews = async (values: ViewRequest, log: ViewLog) => {
	const root = resolve(values.root), output = resolve(values.output), cache = resolve(values.cache);
	const raw: unknown = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'));
	if (!isCatalog(raw)) {
		throw new Error('invalid source OEM release');
	}
	const catalog = raw;
	const packages: Catalog['packages'] = {};
	const pointScenes: Record<string, string> = {};
	const arrivals = new Map<string, [number, number, number][]>();
	let routeBinding = 'none';
	if (values.arrivals) {
		const text = await readFile(resolve(values.arrivals), 'utf8');
		const data: unknown = JSON.parse(text);
		if (
			!data ||
			typeof data !== 'object' ||
			!('release' in data) ||
			data.release !== catalog.release ||
			!('routes' in data) ||
			!Array.isArray(data.routes)
		) {
			throw new Error('arrival routes must bind the exact input release');
		}
		for (const row of data.routes) {
			if (
				!row ||
				typeof row !== 'object' ||
				typeof row.id !== 'string' ||
				row.status !== 'complete' ||
				!Array.isArray(row.points) ||
				row.points.length < 1 ||
				row.points.some(
					(p: unknown) =>
						!Array.isArray(p) ||
						p.length !== 3 ||
						!p.every((v: unknown) => typeof v === 'number' && Number.isFinite(v)),
				) ||
				arrivals.has(row.id)
			) {
				throw new Error('invalid or duplicate arrival route');
			}
			arrivals.set(row.id, row.points);
		}
		routeBinding = createHash('sha256').update('arrival-view-v2:').update(text).digest('hex');
	}
	const points = values.points ? new Set(values.points) : null;
	const scenes = values.scenes ? new Set(values.scenes) : null;
	const subregions = values.subregions ? new Set(values.subregions) : null;
	if (subregions && [...subregions].some((id) => !Object.hasOwn(catalog.files, id))) {
		throw new Error('unknown framing partition');
	}
	if (scenes && [...scenes].some((scene) => !Object.hasOwn(catalog.packages, scene))) {
		throw new Error('unknown framing scene');
	}
	await mkdir(cache, { recursive: true });
	const partitions = new Map<string, Companion>();
	for (const [id, path] of Object.entries(catalog.files)) {
		const value: unknown = JSON.parse(await readFile(join(root, path), 'utf8'));
		if (!isCompanion(value) || value.release !== catalog.release) {
			throw new Error(`invalid companion ${id}`);
		}
		for (const point of value.points) {
			if (
				pointScenes[point.id] ||
				catalog.pointIndex[point.id] !== id ||
				!Object.hasOwn(catalog.packages, point.scene)
			) {
				throw new Error('invalid point binding: ' + point.id);
			}
			pointScenes[point.id] = point.scene;
		}
		partitions.set(id, value);
	}
	if (Object.keys(pointScenes).length !== Object.keys(catalog.pointIndex).length) {
		throw new Error('incomplete point index');
	}
	for (const id of arrivals.keys()) {
		if (![...partitions.values()].some((p) => p.points.some((point) => point.id === id))) {
			throw new Error(`unknown arrival target ${id}`);
		}
	}
	if (
		points &&
		[...points].some((id) => ![...partitions.values()].some((p) => p.points.some((point) => point.id === id)))
	) {
		throw new Error('unknown framing point');
	}
	let count = 0,
		fallback = 0;
	const started = performance.now();
	for (const [scene, entry] of Object.entries(catalog.packages)) {
		if (scenes && !scenes.has(scene)) {
			continue;
		}
		const dir = join(root, entry.path);
		const { source, close } = packageSource(dir, scene);
		try {
			const pkg = await openViewerPackage(source, () => {});
			const focus = values.preview ? firstViewBlobs(pkg) : undefined;
			const chains = chainHashMap(pkg.chains);
			const decoder: Pick<DecodePool, 'run'> = {
				async run<J extends DecodeJob>(job: J): Promise<Extract<Decoded, { kind: J['kind'] }>> {
					const { response } = await decodeData({ ...job, id: 0, buffer: 0, last: true }, job.bytes.data, chains);
					if (response.kind === 'error' || response.kind !== job.kind) {
						throw new Error('offline decoder kind mismatch');
					}
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- discriminant checked against the generic job above
					return response as Extract<Decoded, { kind: J['kind'] }>;
				},
			};
			if (
				pkg.manifest.generation !== entry.generation ||
				pkg.manifest.scene.id !== scene ||
				pkg.manifest.version !== entry.version ||
				pkg.manifest.source.buildGuid !== catalog.source.buildGuid ||
				pkg.manifest.source.contentHash !== catalog.source.contentHash
			) {
				throw new Error(`source mismatch ${scene}`);
			}
			packages[scene] = {
				...entry,
				coreSha256: hash('sha256', await readFile(join(dir, CORE_ARCHIVE))),
				bootSha256: undefined,
			};
			const tree = buildTileTree(pkg.manifest, pkg.tree),
				heights = new Map<number, Uint16Array>();
			const terrain = pkg.manifest.terrain;
			const heightAt = (x: number, z: number): number | null => {
				if (!terrain) {
					return null;
				}
				for (let level = tree.terrainLeafLevel; level >= tree.terrainRootLevel; level--) {
					const node = tree.byId.get(tileId(tileAt(pkg.manifest.tree, level, x, z))),
						blob = node?.terrain?.blob;
					const samples = blob === undefined ? undefined : heights.get(blob);
					if (!node || !samples) {
						continue;
					}
					const side = TERRAIN_PAGE_SAMPLES,
						spacing = node.size / (side - 1),
						fx = Math.min(side - 1, Math.max(0, (x - node.minX) / spacing)),
						fz = Math.min(side - 1, Math.max(0, (z - node.minZ) / spacing));
					const sample = samples[Math.round(fz) * side + Math.round(fx)];
					return isTerrainHole(sample) ? null : terrainHeight(terrain, sample);
				}
				return null;
			};
			const prepareTerrain = async (point: Point) => {
				if (!terrain) {
					return;
				}
				for (let level = tree.terrainRootLevel; level <= tree.terrainLeafLevel; level++) {
					const min = tileAt(pkg.manifest.tree, level, point.position[0] - 16, point.position[2] - 16),
						max = tileAt(pkg.manifest.tree, level, point.position[0] + 16, point.position[2] + 16);
					for (let x = min.x; x <= max.x; x++) {
						for (let z = min.z; z <= max.z; z++) {
							const blob = tree.byId.get(tileId({ level, x, z }))?.terrain?.blob;
							if (blob === undefined || heights.has(blob)) {
								continue;
							}
							const record = pkg.blobs[blob];
							let data: ArrayBuffer;
							if (record.archive === 0) {
								data = await pkg.readCoreBlob(blob);
							} else {
								const range = pkg.blobRange(blob);
								data = (
									await source.readRange(range.path, {
										offset: range.start,
										length: range.length,
										fileSize: range.archiveSize,
									})
								).buffer;
							}
							const decoded = await decoder.run(
								{
									kind: 'heights',
									bytes: new SharedBytes(data, 1),
									offset: 0,
									length: data.byteLength,
									codec: record.codec,
									rawLength: record.rawLength,
								},
								new AbortController().signal,
							);
							heights.set(blob, decoded.samples);
						}
					}
				}
			};
			for (const [subregion, partition] of partitions) {
				if (subregions && !subregions.has(subregion)) {
					continue;
				}
				const rows = partition.points
					.filter((p) => p.scene === scene && (!points || points.has(p.id)))
					.toSorted(
						(a, b) =>
							Math.floor(a.position[0] / 64) - Math.floor(b.position[0] / 64) ||
							Math.floor(a.position[2] / 64) - Math.floor(b.position[2] / 64),
					);
				if (rows.length === 0) {
					continue;
				}
				const states = companionStates(pkg.manifest.states, partition);
				const completed = openTraversalPicksByIndex(states.controls);
				const checkpoint = join(
					cache,
					`${scene}-${subregion}${routeBinding === 'none' ? '' : '-' + routeBinding}.json`,
				);
				let saved: Record<string, NonNullable<Point['view']>> = {};
				try {
					const value: unknown = JSON.parse(await readFile(checkpoint, 'utf8'));
					if (
						!value ||
						typeof value !== 'object' ||
						Array.isArray(value) ||
						!Object.values(value).every(isPointView)
					) {
						throw new Error('invalid view checkpoint');
					}
					saved = Object.fromEntries(
						Object.entries(value).filter((item): item is [string, NonNullable<Point['view']>] =>
							isPointView(item[1]),
						),
					);
				} catch (error) {
					if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
						throw error;
					}
				}
				let dirty = false;
				const flush = async () => {
					if (!dirty) {
						return;
					}
					const pending = checkpoint + '.' + randomUUID() + '.tmp';
					await writeFile(pending, JSON.stringify(saved));
					await rename(pending, checkpoint);
					dirty = false;
				};
				for (const point of rows) {
					const level = pkg.manifest.levels.find((l) => l.id === point.level);
					if (!level) {
						throw new Error(`missing point level ${point.id}`);
					}
					const { picks, shown } = viewState(states, point, completed);
					const key = await pointViewKey(pkg.manifest.generation, point.level, point.position, shown);
					let view = saved[point.id];
					if (
						values.rebuild ||
						!view ||
						view.key !== key ||
						(focus && !view.focus) ||
						(view.focus && !validFocus(view.focus, pkg.blobs))
					) {
						await prepareTerrain(point);
						const arrival = arrivals.get(point.id);
						if (arrival && Math.hypot(...arrival.at(-1)!.map((v, axis) => v - point.position[axis])) > 1) {
							throw new Error(`arrival route misses target ${point.id}`);
						}
						const framing = arrival ? arrivalFraming(arrival) : undefined;
						const pose = await pointPreview(
							pkg,
							decoder,
							point.position,
							states,
							pkg.manifest.levels.indexOf(level),
							picks,
							heightAt,
							new AbortController().signal,
							framing,
							focus,
						);
						view = { key, ...pose };
						saved[point.id] = view;
						dirty = true;
					}
					point.view = view;
					count++;
					fallback += Number(!view.clear);
					if (count % 100 === 0) {
						await flush();
						log(
							`${scene}: ${count} points, ${fallback} fallbacks, ${Math.round((performance.now() - started) / 1000)} s`,
						);
					}
					// Keep only height pages needed around the next target; instances/geometry have their own bounded cache.
					if (heights.size > 512) {
						heights.clear();
					}
				}
				await flush();
			}
		} finally {
			await close();
		}
	}
	if (scenes || subregions || points) {
		log({
			scenes: scenes ? [...scenes] : null,
			subregions: subregions ? [...subregions] : null,
			points: count,
			fallback,
			seconds: Math.round((performance.now() - started) / 1000),
			checkpointOnly: true,
		});
		return;
	}
	// Keep the resolved partitions in memory. A concurrent bake may replace the
	// checkpoints as soon as this function returns.
	const digest = hash(
		'sha256',
		JSON.stringify(
			[...partitions].map(([id, part]) => [id, part.points.map((point) => [point.id, point.view])]),
		),
	);
	return {
		digest,
		assemble: (parent = output) =>
			assemble(
				{
					root,
					catalog,
					packages,
					pointScenes,
					partitions,
					count,
					fallback,
					started,
					log,
					values,
				},
				parent,
			),
	};
};

async function assemble(
	{
		root,
		catalog,
		packages,
		pointScenes,
		partitions,
		count,
		fallback,
		started,
		log,
		values,
	}: {
		root: string;
		catalog: Catalog;
		packages: Catalog['packages'];
		pointScenes: Record<string, string>;
		partitions: Map<string, Companion>;
		count: number;
		fallback: number;
		started: number;
		log: ViewLog;
		values: { preview?: boolean; colours?: string; surfaces?: string; probes?: string };
	},
	output: string,
) {
	await mkdir(output, { recursive: true });
	let release: string;
	let destination: string;
	const stage = await mkdtemp(join(output, '.framing-'));
	try {
		for (const [scene, entry] of Object.entries(packages)) {
			const dir = join(root, entry.path);
			const core = await readCore(dir);
			if (core.generation !== entry.generation) {
				throw new Error('package changed while baking ' + scene);
			}
			for (const archive of core.archives) {
				const target = join(stage, entry.path, archive.name);
				await mkdir(dirname(target), { recursive: true });
				await link(await realpath(join(dir, archive.name)), target);
			}
			// Generate the transport representation from the exact linked core.
			const bytes = await readFile(join(stage, entry.path, CORE_ARCHIVE));
			if (hash('sha256', bytes) !== entry.coreSha256) {
				throw new Error('core changed while baking ' + scene);
			}
			await writeFile(
				join(stage, entry.path, CORE_BROTLI),
				brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
			);
			if (values.preview) {
				const directory = join(stage, entry.path);
				const { source, close } = packageSource(directory, scene);
				try {
					const pkg = await openViewerPackage(source, () => {});
					const cloth = await writeClothPages(pkg, directory);
					entry.bootSha256 = await writeBoot(directory, bytes, core, cloth, {
						colours: values.colours && resolve(values.colours, scene),
						surfaces: values.surfaces && resolve(values.surfaces, scene),
						probes: values.probes && resolve(values.probes, scene),
					});
				} finally {
					await close();
				}
			}
		}
		// changing the optional transport must also change the immutable release URL.
		release = createHash('sha256')
			.update(JSON.stringify({ base: catalog.release, packages, framing: 7, partitions: [...partitions] }))
			.digest('hex')
			.slice(0, 16);
		destination = join(output, release);
		for (const [id, partition] of partitions) {
			await writeJson(join(stage, catalog.files[id]), { ...partition, release });
		}
		if (catalog.navigation) {
			const navigation: unknown = JSON.parse(await readFile(join(root, catalog.navigation), 'utf8'));
			if (!isNavigation(navigation) || !matchesNavigation(navigation, catalog)) {
				throw new Error('invalid navigation companion');
			}
			await writeJson(join(stage, catalog.navigation), { ...navigation, release });
		}
		await writeJson(join(stage, 'index.json'), {
			...catalog,
			release,
			packages,
			pointScenes,
			framing: { version: 7, profile: 'completed', points: count },
		});
		await rename(stage, destination);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
	log({
		release,
		points: count,
		fallback,
		seconds: Math.round((performance.now() - started) / 1000),
		destination,
	});
}
