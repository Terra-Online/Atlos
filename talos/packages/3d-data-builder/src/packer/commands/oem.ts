import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, link, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { zstdDecompressSync } from 'node:zlib';

import {
	PACKAGE_FORMAT,
	PACKAGE_VERSION,
	type PackageManifest,
} from '@endfield/noclip-format/manifest';
import {
	companionStates,
	type Catalog,
	type Companion,
	type CompanionControl,
	type Point,
} from '@endfield/noclip-format/oem';

import { fromUint8Array, openArchive } from '@mary-ext/czar';

import { withContext, type Context } from '3d-data-builder/install/context';
import { pointPresets } from '../game/oem-presets.ts';
import { labelStory, mainStoryOrder } from '3d-data-builder/game/state/story';

/* oxlint-disable no-await-in-loop -- one stateful decoder and bounded archive copies; never decode concurrently */

export const summary =
	'export an immutable OEM companion release: oem --atlos <talos> --packages <dir> -o <dir>';

/** command usage, available without opening the install */
export const usage = 'usage: oem --atlos <talos> --packages <dir> -o <releases>';

/**
 * reads a core without importing the browser viewer or changing its archive format.
 *
 * @param path package directory
 * @returns the current package's manifest
 * @throws {Error} for a foreign or incompatible package
 */
export const readCore = async (path: string): Promise<PackageManifest> => {
	const archive = await openArchive(fromUint8Array(await readFile(join(path, 'core.czar'))));
	const entry = archive.get('manifest.json.zst');
	if (!entry) {
		throw new Error(`missing manifest in ${path}`);
	}
	const value: unknown = JSON.parse(zstdDecompressSync(await entry.bytes()).toString());
	if (
		!value ||
		typeof value !== 'object' ||
		!('format' in value) ||
		value.format !== PACKAGE_FORMAT ||
		!('version' in value) ||
		value.version !== PACKAGE_VERSION
	) {
		throw new Error(`incompatible package ${path}`);
	}
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same versioned contract as the viewer's core reader
	return value as PackageManifest;
};

export const sceneIds = [
	'map01',
	'map02',
	'indie_dg005',
	'indie_dg007',
	'indie_dg016',
	'base01_lv001',
	'dung01_wrdg001',
];

type Marker = Pick<Point, 'id' | 'region' | 'subregion' | 'tier'>;

async function rawMarkers(atlos: string) {
	const regionConfig: unknown = JSON.parse(await readFile(join(atlos, 'src/data/map/region.json'), 'utf8'));
	if (!regionConfig || typeof regionConfig !== 'object' || Array.isArray(regionConfig)) {
		throw new Error('invalid OEM region configuration');
	}
	const subregions = new Map<string, string>();
	for (const [region, config] of Object.entries(regionConfig)) {
		if (
			!config ||
			typeof config !== 'object' ||
			!('subregions' in config) ||
			!Array.isArray(config.subregions)
		) {
			throw new Error(`invalid subregions for ${region}`);
		}
		for (const subregion of config.subregions) {
			if (typeof subregion !== 'string' || !/^[A-Z]+_\d+$/.test(subregion) || subregions.has(subregion)) {
				throw new Error(`invalid or duplicate OEM subregion: ${String(subregion)}`);
			}
			subregions.set(subregion, region);
		}
	}
	const result: Marker[] = [];
	for (const [subregion, region] of [...subregions].toSorted(([a], [b]) => a.localeCompare(b))) {
		const file = `${subregion}.json`;
		const rows: unknown = JSON.parse(await readFile(join(atlos, 'src/data/marker/data', file), 'utf8'));
		if (!Array.isArray(rows)) {
			throw new Error(`invalid marker partition ${file}`);
		}
		for (const raw of rows) {
			if (!Array.isArray(raw) || raw.length < 6 || !Number.isFinite(raw[4])) {
				throw new Error(`invalid marker tuple in ${file}`);
			}
			result.push({ id: String(raw[0]), tier: Number(raw[4]), region, subregion });
		}
	}
	return result;
}

// A complete ownership scan is cheap next to compiling the visual packages.
// No package bytes are needed to distinguish an outside entity from a missing one.
export async function readEntities(ctx: Context, markers: readonly Marker[]) {
	const { readLevels } = await import('3d-data-builder/levels');
	const { owners } = await readLevels(ctx, {
		owners: { scenes: sceneIds, ids: markers.map((m) => m.id) },
	});
	const { source, controls: drafts } = owners;
	const points: Point[] = owners.entities.map((entity, index) => {
		const { id, scene, level, position, condition, locks, unknown, source } = entity;
		const { region, subregion, tier } = markers[index];
		return {
			id,
			scene,
			level,
			region,
			subregion,
			tier,
			position,
			condition,
			locks,
			drivers: [],
			unknown,
			presets: [],
			source,
		};
	});
	const missions = await labelStory(ctx.world, drafts);
	const extra: CompanionControl[] = drafts.map((control) => {
		if (control.source.kind !== 'user') {
			throw new Error(`companion control ${control.id} is not user-set`);
		}
		return { ...control, source: control.source };
	});
	const labels: Companion['labels'] = {};
	for (const [locale, language] of Object.entries({
		'en-US': 'EN',
		'zh-CN': 'CN',
		'zh-TW': 'TC',
		'ja-JP': 'JP',
		'ko-KR': 'KR',
		'ru-RU': 'RU',
		'es-ES': 'MX',
		'pt-BR': 'BR',
		'de-DE': 'DE',
		'fr-FR': 'FR',
		'vi-VN': 'VN',
		'th-TH': 'TH',
		'id-ID': 'ID',
		'it-IT': 'IT',
	})) {
		const controls = extra.map((c) => ({ ...c })),
			names = await labelStory(ctx.world, controls, language);
		labels[locale] = Object.fromEntries(
			controls.map((c) => {
				const story = c.story;
				const mission = names.find((m) => m.id === story?.mission)?.name;
				return [c.id, c.story?.role === 'quest' && mission ? `${mission}: ${c.name}` : c.name];
			}),
		);
	}
	return { source, points, controls: extra, missions, labels };
}

export type Entities = Awaited<ReturnType<typeof readEntities>>;

export async function writeCatalog(
	{ source, points, controls: extra, missions, labels }: Entities,
	packages: ReadonlyMap<string, string>,
	output: string,
	immutable = false,
) {
	const cores = new Map<string, PackageManifest>();
	for (const [scene, dir] of packages) {
		if (!sceneIds.includes(scene)) throw new Error('unknown scene ' + scene);
		const core = await readCore(dir);
		if (core.scene.id !== scene || core.source.buildGuid !== source.buildGuid ||
			core.source.contentHash !== source.contentHash || core.subset !== null) {
			throw new Error('package/source mismatch or partial package: ' + scene);
		}
		cores.set(scene, core);
	}
	const partitions = new Map<string, Point[]>();
	for (const point of points) {
		const { scene, level, id, subregion } = point;
		const core = cores.get(scene);
		if (!core || !core.levels.some((l) => l.id === level && l.instances > 0)) {
			throw new Error('no packed level for ' + id + ': ' + scene + '/' + level);
		}
		if (!/^[A-Z]+_\d+$/.test(subregion)) throw new Error('invalid partition ' + subregion);
		const drivers = point.source.kind === 'marker' ? [] :
			core.states.controls.find((c) => c.kind === 'script' && c.id === 'script:' + id)?.drivers ?? [];
		partitions.getOrInsertComputed(subregion, () => []).push({ ...point, drivers, unknown: [...point.unknown] });
	}
	const payloads = new Map<string, Companion>();
	const sceneStates = new Map<string, PackageManifest['states']>();
	const presets = new Map<string, Point['presets']>();
	for (const [subregion, points] of partitions) {
		for (const p of points) {
			if (p.source.kind === 'marker') continue;
			const key = `${p.scene}:${JSON.stringify(p.condition)}`;
			let choices = presets.get(key);
			if (!choices) {
				const states = sceneStates.getOrInsertComputed(p.scene, (scene) => {
					const merged = companionStates(cores.get(scene)!.states, { controls: extra, missions });
					merged.mainStory = mainStoryOrder(merged.missions).map((id) =>
						merged.missions.findIndex((mission) => mission.id === id),
					);
					return merged;
				});
				choices = pointPresets(states, p.condition);
				presets.set(key, choices);
			}
			p.presets = choices;
			if (!p.presets.some((preset) => preset.satisfies)) {
				p.unknown.push('no-consistent-story-preset');
			}
		}
		payloads.set(subregion, { version: 1, release: '', controls: extra, missions, labels, points });
	}
	const release = createHash('sha256')
		.update(
			JSON.stringify({
				source,
				generations: [...cores.values()].map((c) => c.generation),
				payloads: [...payloads],
			}),
		)
		.digest('hex')
		.slice(0, 16);
	const destination = join(output, release);
	await mkdir(join(destination, 'points'), { recursive: true });
	const catalog: Catalog = {
		format: 'oem-noclip',
		version: 1,
		release,
		source,
		packages: {},
		files: {},
		pointIndex: {},
		...(immutable ? { pointScenes: {} } : {}),
	};
	for (const [scene, core] of cores) {
		catalog.packages[scene] = {
			path: `packages/${scene}/`,
			generation: core.generation,
			version: core.version,
		};
		for (const archive of core.archives) {
			const target = join(destination, 'packages', scene, archive.name);
			await mkdir(resolve(target, '..'), { recursive: true });
			const file = join(packages.get(scene)!, archive.name);
			if (immutable) await link(file, target);
			else await cp(file, target, {
				force: false,
				errorOnExist: true,
				mode: constants.COPYFILE_FICLONE,
			});
		}
	}
	for (const [id, payload] of payloads) {
		payload.release = release;
		catalog.files[id] = `points/${id}.json`;
		for (const point of payload.points) {
			if (catalog.pointIndex[point.id]) {
				throw new Error(`duplicate point ${point.id}`);
			}
			catalog.pointIndex[point.id] = id;
			if (catalog.pointScenes) catalog.pointScenes[point.id] = point.scene;
		}
		await writeFile(join(destination, catalog.files[id]), JSON.stringify(payload));
	}
	await writeFile(join(destination, 'index.json'), JSON.stringify(catalog));
	return catalog;
}

export const run = async (args: string[]): Promise<void> => {
	const { values } = parseArgs({
			args,
			options: {
				config: { type: 'string' },
				atlos: { type: 'string' },
				packages: { type: 'string' },
				output: { type: 'string', short: 'o' },
			},
		});
		if (!values.atlos || !values.packages || !values.output) {
			throw new Error(summary);
		}
		const atlos = resolve(values.atlos),
			packages = resolve(values.packages),
			output = resolve(values.output);
	const rows = await rawMarkers(atlos);
	const entities = await withContext(values.config, (ctx) => readEntities(ctx, rows));
	const dirs = new Map(sceneIds.map((scene) => [scene, join(packages, scene)]));
	const catalog = await writeCatalog(entities, dirs, output);
	console.log('OEM release ' + catalog.release + ': ' + Object.keys(catalog.pointIndex).length +
		' points, ' + dirs.size + ' scenes, ' + join(output, catalog.release));
};
