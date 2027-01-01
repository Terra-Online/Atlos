import { hashText, jsonReplacer } from '3d-data-builder/cli/helpers';
import { type Context, withContext } from '3d-data-builder/install/context';
import { compareNatural } from '3d-data-builder/install/util/compare';
import { mapPool } from '3d-data-builder/install/util/pool';
import { VfsGroup } from '3d-data-builder/install/vfs';
import type { WorldIndex } from '3d-data-builder/install/world-index';

import { readViewStates, records, text } from '3d-data-builder/game/interactives/view-state-poses';
import { toScript } from '3d-data-builder/game/script-drivers';

import type { DataArgs } from './parser.ts';

/**
 * runs `endfield-noclip data`
 *
 * @param args parsed CLI arguments
 */
export const runData = async (args: DataArgs): Promise<void> => {
	await withContext(args.config, async (context) => {
		switch (args.subcommand) {
			case 'scripts': {
				await readScripts(context, args.level, {
					id: args.id,
					filter: args.filter,
					limit: args.limit,
					json: args.json,
				});
				break;
			}
			case 'view-states': {
				await readViewStatesCmd(context, {
					model: args.model,
					emissive: args.emissive,
					filter: args.filter,
					limit: args.limit,
					json: args.json,
				});
				break;
			}
		}
	});
};

// #region scripts

const SCRIPT_ROOT = 'Beyond_Gameplay_LevelScriptDataForMemoryPack';

/** expands a level id, scene name, or comma-separated list into unique level ids */
const expandLevels = async (world: WorldIndex, target: string): Promise<string[]> => {
	const levels: string[] = [];
	const seen = new Set<string>();
	for (const part of target.split(',').filter(Boolean)) {
		// oxlint-disable-next-line no-await-in-loop -- usually 1 target
		const partition = await world.partition(part);
		const expanded =
			partition !== undefined && partition.levels.length > 0 ? partition.levels.map((l) => l.id) : [part];
		for (const id of expanded) {
			if (!seen.has(id)) {
				seen.add(id);
				levels.push(id);
			}
		}
	}
	return levels;
};

const readScripts = async (
	context: Context,
	target: string,
	options: { id: string | undefined; filter: RegExp | undefined; limit: number; json: boolean },
): Promise<void> => {
	const [group, levels] = await Promise.all([
		context.vfs.group(VfsGroup.JsonData),
		expandLevels(context.world, target),
	]);
	const entries: { level: string; prefix: string; name: string }[] = [];
	for (const level of levels) {
		const prefix = `Data/Json/LevelScriptData/${level}/`;
		const files = group.catalog
			.names()
			.filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
			.filter((name) => options.id === undefined || name === `${prefix}${options.id}.json`)
			.toArray();
		files.sort(compareNatural);
		for (const name of files) {
			entries.push({ level, prefix, name });
		}
	}
	if (entries.length === 0) {
		throw new Error(
			`no level scripts found for ${target}${options.id === undefined ? '' : ` id ${options.id}`}`,
		);
	}

	const mp = await context.memoryPack();
	const multiLevel = levels.length > 1;
	const matched: object[] = [];
	for (const { level, prefix, name } of entries) {
		const scriptId = name.slice(prefix.length, -'.json'.length);
		// oxlint-disable-next-line no-await-in-loop -- stops at --limit
		const decoded = mp.decode(await context.vfs.read(VfsGroup.JsonData, name), SCRIPT_ROOT);
		if (options.filter !== undefined && !options.filter.test(JSON.stringify(decoded, jsonReplacer))) {
			continue;
		}
		if (options.id !== undefined || options.json) {
			matched.push({ id: scriptId, level, file: name, data: decoded });
		} else {
			const graph = toScript(scriptId, level, decoded);
			const types = new Set<string>();
			if (graph !== null) {
				for (const node of graph.nodes.values()) {
					if (typeof node.$type === 'string') {
						types.add(node.$type.replace(/^Beyond_Gameplay_(Actions_)?/, '').replace(/ForMemoryPack$/, ''));
					}
				}
			}
			const list = [...types];
			const levelPrefix = multiLevel ? `${level.padEnd(14)} ` : '';
			console.log(
				`${levelPrefix}${scriptId.padEnd(14)} ${String(graph?.headers.length ?? 0).padStart(2)} headers  ${String(graph?.nodes.size ?? 0).padStart(3)} nodes  ${list.slice(0, 6).join(', ')}${list.length > 6 ? ` (+${list.length - 6})` : ''}`,
			);
			matched.push({ id: scriptId });
		}
		if (matched.length >= options.limit) {
			break;
		}
	}
	if (options.id !== undefined || options.json) {
		console.log(
			JSON.stringify(
				options.id !== undefined && matched.length === 1 ? matched[0] : matched,
				jsonReplacer,
				'\t',
			),
		);
	}
	console.error(
		`${matched.length} scripts matched out of ${entries.length}${matched.length === options.limit ? ' (limit reached; raise --limit for more)' : ''}`,
	);
};

// #endregion

// #region view-states

const VIEW_STATE_PREFIX = 'Data/Json/Interactive/ModelViewStateControllerData/';
const VIEW_STATE_SUFFIX = '.json';
const VIEW_STATE_CONCURRENCY = 16;

interface EmissiveStateHit {
	state: string;
	configHash: string;
	configPath: string | null;
}

const readViewStatesCmd = async (
	context: Context,
	options: {
		model: RegExp | undefined;
		emissive: RegExp | undefined;
		filter: RegExp | undefined;
		limit: number;
		json: boolean;
	},
): Promise<void> => {
	const group = await context.vfs.group(VfsGroup.JsonData);
	const models: string[] = [];
	for (const entry of group.catalog) {
		if (!entry.name.startsWith(VIEW_STATE_PREFIX) || !entry.name.endsWith(VIEW_STATE_SUFFIX)) {
			continue;
		}
		const model = entry.name.slice(VIEW_STATE_PREFIX.length, -VIEW_STATE_SUFFIX.length);
		if (options.model === undefined || options.model.test(model)) {
			models.push(model);
		}
	}
	models.sort(compareNatural);

	// warm up MemoryPack schema & StringPathHash once before fanning out
	await context.memoryPack();
	if (options.emissive !== undefined || !options.json) {
		await context.world.pathHash();
	}

	const rows: {
		model: string;
		states: string[];
		emissives: EmissiveStateHit[];
		data?: unknown;
	}[] = [];

	await mapPool(models, VIEW_STATE_CONCURRENCY, async (model) => {
		const vs = await readViewStates(context, { model, source: model });
		if (vs === null) {
			return;
		}
		const states: string[] = [];
		const emissives: EmissiveStateHit[] = [];
		for (const ac of records(vs.data.modelAnimatorDatas)) {
			for (const layer of records(ac.layerFsmDatas)) {
				for (const state of records(layer.stateDatas)) {
					const stateName = text(state.stateName) ?? text(state.name) ?? '?';
					states.push(stateName);
					for (const behavior of records(state.behaviors)) {
						const type = text(behavior.$type);
						if (type === null || !type.endsWith('_MVSCEmissiveBehaviorDataForMemoryPack')) {
							continue;
						}
						const rawHash = behavior.emissiveConfigHash;
						if (typeof rawHash !== 'string' && typeof rawHash !== 'number' && typeof rawHash !== 'bigint') {
							continue;
						}
						const hash = BigInt.asUintN(64, BigInt(rawHash));
						if (hash === 0n) {
							continue;
						}
						// oxlint-disable-next-line no-await-in-loop -- cached table lookup
						const configPath = (await context.world.pathOf(hash)) ?? null;
						emissives.push({
							state: stateName,
							configHash: hashText(hash),
							configPath,
						});
					}
				}
			}
		}

		if (options.emissive !== undefined) {
			const matchedEmissives = emissives.filter(
				(e) =>
					(e.configPath !== null && options.emissive!.test(e.configPath)) ||
					options.emissive!.test(e.configHash),
			);
			if (matchedEmissives.length === 0) {
				return;
			}
		}
		if (options.filter !== undefined && !options.filter.test(JSON.stringify(vs.data, jsonReplacer))) {
			return;
		}
		rows.push({
			model,
			states,
			emissives,
			...(options.json ? { data: vs.data } : {}),
		});
	});

	rows.sort((a, b) => compareNatural(a.model, b.model));
	const shown = rows.slice(0, options.limit);
	if (options.json) {
		console.log(JSON.stringify(shown, jsonReplacer, '\t'));
	} else {
		for (const row of shown) {
			let emText = '';
			if (row.emissives.length > 0) {
				const list = row.emissives
					.map((e) => `${e.state}→${e.configPath?.split('/').pop() ?? e.configHash}`)
					.join(', ');
				emText = `  emissives: ${list}`;
			}
			console.log(`${row.model.padEnd(44)} states=${row.states.length}${emText}`);
		}
	}
	console.error(
		`${shown.length} of ${rows.length} view states (scanned ${models.length})${rows.length > options.limit ? ' (raise --limit for more)' : ''}`,
	);
};

// #endregion
