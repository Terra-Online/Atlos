import { pointViewKey } from '@endfield/noclip-viewer/offline';
import { hash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { conditionVisible, resolveSceneValues } from '@endfield/noclip-format/conditions';
import { CORE_ARCHIVE, validateManifest, webArchivePath, WEB_FEATURES } from '@endfield/noclip-format/manifest';
import { isNavigation, matchesNavigation } from '@endfield/noclip-format/navigation';
import {
	companionStates,
	pointPicks,
	isCatalog,
	isCompanion,
	validFocus,
} from '@endfield/noclip-format/oem';
import type { StatesInfo } from '@endfield/noclip-format/states';
import { openTraversalPicksByIndex } from '@endfield/noclip-format/story';
import { indexedCondition } from '../game/oem-presets.ts';
import { viewState } from './oem-release.ts';


import { checkBoot } from './oem-boot.ts';
import { readCore } from './oem.ts';

export const summary = 'validate every archive, point and authored preset: oem-check <release-directory>';

/** command usage, available without opening the install */
export const usage = 'usage: oem-check <release-directory>';

export const run = async (args: string[]): Promise<void> => {
	if (args.length !== 1) {
		throw new Error(summary);
	}
	console.log(JSON.stringify(await checkRelease(resolve(args[0]))));
};

export async function checkRelease(root: string) {
	const value: unknown = JSON.parse(await readFile(join(root, 'index.json'), 'utf8'));
	if (!isCatalog(value)) {
		throw new Error('invalid OEM catalog');
	}
	const catalog = value;
	const cores = new Map<string, Awaited<ReturnType<typeof readCore>>>();
	const bootBlobs = new Map<string, Awaited<ReturnType<typeof checkBoot>>['blobs']>();
	let archives = 0,
		bytes = 0,
		points = 0,
		presets = 0,
		unknown = 0,
		views = 0,
		fallbackViews = 0;
	const counted = new Set<string>();
	for (const [scene, entry] of Object.entries(catalog.packages)) {
		// oxlint-disable-next-line no-await-in-loop -- bound memory while opening scene cores
		const core = validateManifest(await readCore(join(root, entry.path)), WEB_FEATURES);
		if (entry.coreSha256) {
			// oxlint-disable-next-line no-await-in-loop -- bound peak memory to one startup archive
			const coreBytes = await readFile(join(root, entry.path, CORE_ARCHIVE));
			if (hash('sha256', coreBytes) !== entry.coreSha256) {
				throw new Error('core digest mismatch: ' + scene);
			}
			if (entry.bootSha256) {
				// oxlint-disable-next-line no-await-in-loop -- each scene has a separate range layer and simulation
				const extra = await checkBoot(join(root, entry.path), entry.coreSha256, entry.bootSha256);
				bootBlobs.set(scene, extra.blobs);
				archives += extra.archives;
				bytes += extra.bytes;
			}
		}
		if (
			core.scene.id !== scene ||
			core.generation !== entry.generation ||
			core.version !== entry.version ||
			core.source.buildGuid !== catalog.source.buildGuid ||
			core.source.contentHash !== catalog.source.contentHash
		) {
			throw new Error(`package mismatch: ${scene}`);
		}
		cores.set(scene, core);
		for (const archive of core.archives) {
			// oxlint-disable-next-line no-await-in-loop -- metadata-only verification, no archive bodies read
			const path = join(root, entry.path, webArchivePath(archive.name));
			const size = (await stat(path)).size;
			if (archive.role !== 'core' && archive.size !== size) {
				throw new Error(`archive size mismatch: ${scene}/${archive.name}`);
			}
			if (!counted.has(path)) {
				counted.add(path);
				archives++;
				bytes += size;
			}
		}
	}
	if (catalog.navigation) {
		const data: unknown = JSON.parse(await readFile(join(root, catalog.navigation), 'utf8'));
		if (
			!isNavigation(data) ||
			!matchesNavigation(data, catalog) ||
			data.routes.some((r) => !cores.get(r.scene)?.levels.some((l) => l.id === r.level))
		) {
			throw new Error('navigation release/source/level mismatch');
		}
	}
	const seen = new Set<string>();
	for (const [subregion, path] of Object.entries(catalog.files)) {
		// oxlint-disable-next-line no-await-in-loop -- release each partition before loading the next
		const partition: unknown = JSON.parse(await readFile(join(root, path), 'utf8'));
		if (!isCompanion(partition) || partition.release !== catalog.release) {
			throw new Error(`invalid companion: ${path}`);
		}
		const states = new Map<string, StatesInfo>();
		const completed = new Map<string, ReturnType<typeof openTraversalPicksByIndex>>();
		for (const point of partition.points) {
			if (seen.has(point.id) || point.subregion !== subregion || catalog.pointIndex[point.id] !== subregion) {
				throw new Error(`point index mismatch: ${point.id}`);
			}
			seen.add(point.id);
			if (catalog.pointScenes && catalog.pointScenes[point.id] !== point.scene) {
				throw new Error('wrong preview scene: ' + point.id);
			}
			points++;
			unknown += Number(point.unknown.length > 0);
			const base = cores.get(point.scene)?.states;
			if (!base || !cores.get(point.scene)?.levels.some((l) => l.id === point.level && l.instances > 0)) {
				throw new Error(`missing level: ${point.id}`);
			}
			let merged = states.get(point.scene);
			if (!merged) {
				merged = companionStates(base, partition);
				states.set(point.scene, merged);
			}
			if (catalog.framing) {
				if (!point.view) {
					throw new Error(`missing baked view: ${point.id}`);
				}
				const blobs = bootBlobs.get(point.scene);
				if (blobs && point.view.focus && !validFocus(point.view.focus, blobs)) {
					throw new Error(`invalid first-view members: ${point.id}`);
				}
				const traversal = completed.getOrInsertComputed(point.scene, () =>
					openTraversalPicksByIndex(merged.controls),
				);
				const { picks, shown } = viewState(merged, point, traversal);
				// oxlint-disable-next-line no-await-in-loop -- validate each point against the exact selected profile
				const key = await pointViewKey(
					cores.get(point.scene)!.generation,
					point.level,
					point.position,
					shown,
				);
				if (
					point.view.key !== key ||
					Math.hypot(point.view.position[0] - point.position[0], point.view.position[2] - point.position[2]) <
						9.999
				) {
					throw new Error(`invalid baked view binding or distance: ${point.id}`);
				}
				for (const interaction of point.view.interactions ?? []) {
					const control = merged.controls.find((entry) => entry.id === interaction.control);
					if (
						!control ||
						control.source.kind !== 'user' ||
						resolveSceneValues(merged, picks)[merged.controls.indexOf(control)] !== interaction.before ||
						!control.values.some((option) => option.value === interaction.after) ||
						!point.view.clear
					) {
						throw new Error(`invalid obstruction preview: ${point.id}`);
					}
				}
				views++;
				fallbackViews += Number(!point.view.clear);
			}
			const condition = indexedCondition(merged, point.condition);
			for (const preset of point.presets) {
				presets++;
				if (
					condition &&
					conditionVisible(condition, resolveSceneValues(merged, pointPicks(merged.controls, preset.picks))) !== preset.satisfies
				) {
					throw new Error(`invalid preset: ${point.id}/${preset.id}`);
				}
			}
		}
	}
	if (catalog.framing && catalog.framing.points !== views) {
		throw new Error('baked view coverage mismatch');
	}
	if (
		seen.size !== Object.keys(catalog.pointIndex).length ||
		(catalog.pointScenes && seen.size !== Object.keys(catalog.pointScenes).length)
	) {
		throw new Error('catalog contains points absent from its partitions');
	}
	return { release: catalog.release, scenes: cores.size, archives, bytes, points, presets, unknown, views, fallbackViews };
}
