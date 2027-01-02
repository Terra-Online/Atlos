import { FormatError } from '@atlos/endfield-formats/binary/binary-reader';
import { readInteractiveTable } from '@atlos/endfield-formats/endfield/interactive-model';
import {
	levelInteractiveFromValue,
	type InteractiveParam,
	type LevelInteractive,
} from '@atlos/endfield-formats/endfield/level-interactives';
import type { MemoryPackValue } from '@atlos/endfield-formats/endfield/memory-pack';
import { transformPoint, trsMatrix, unityEulerQuaternion } from '@atlos/endfield-formats/unity/transform';

import type { Context } from '@atlos/endfield-install/context';
import { VfsGroup } from '@atlos/endfield-install/vfs';

import { componentParams } from './interactives/component-params.ts';
import type { Script } from './script-drivers.ts';

type Vec3 = [number, number, number];
type State = 'active' | 'unknown';
const STEAM = {
	suffix: '_InteractiveSteamBlockerComponentDataForMemoryPack',
	diffKey: 'Comp_SteamBlocker',
	type: 91,
};
const isRecord = (value: unknown): value is { [key: string]: MemoryPackValue } =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const floats = (value: InteractiveParam | undefined, type: number): number[] => {
	if (!value || value.type !== type) {
		throw new FormatError('invalid steam parameter type');
	}
	return value.values.map(({ bits }) => {
		const view = new DataView(new ArrayBuffer(4));
		view.setUint32(0, Number(BigInt.asUintN(32, bits)), true);
		const result = view.getFloat32(0, true);
		if (!Number.isFinite(result)) {
			throw new FormatError('nonfinite steam parameter');
		}
		return result;
	});
};
const scalar = (value: InteractiveParam | undefined) => {
	const values = floats(value, 5);
	if (values.length !== 1 || values[0] < 0) {
		throw new FormatError('invalid steam dimensions');
	}
	return values[0];
};
const bool = (value: InteractiveParam | undefined) => {
	if (!value || value.type !== 1 || value.values.length !== 1 || ![0n, 1n].includes(value.values[0].bits)) {
		throw new FormatError('invalid steam boolean');
	}
	return value.values[0].bits === 1n;
};

/**
 * @param template decoded interactive template, including variants
 * @param row matching placed interactive
 * @param state whether its continuously emitting component has unresolved lifecycle controls
 * @returns one maximum jet envelope per nozzle, or an empty list without a steam component
 * @throws for malformed supported component parameters or placement transforms
 */
export const steamHazards = (template: MemoryPackValue, row: LevelInteractive, state: State) => {
	const params = componentParams(template, row, STEAM);
	if (!params) {
		return [];
	}
	if (![row.position, row.rotation, row.scale].every((v) => v.length === 3 && v.every(Number.isFinite))) {
		throw new FormatError('invalid steam placement');
	}
	const positions = floats(params.get('position_list'), 12);
	if (positions.length % 3) {
		throw new FormatError('invalid steam nozzle positions');
	}
	const length = scalar(params.get('max_length'));
	const height = scalar(params.get(bool(params.get('variable_3')) ? 'size_y' : 'height'));
	// the component's collision width is independent of its visual effect and nozzle spacing.
	const width = 0.05;
	const matrix = trsMatrix(row.position, unityEulerQuaternion(row.rotation), row.scale);
	const upright = [row.rotation[0], row.rotation[2]].every((angle) => angle % 360 === 0);
	return Array.from({ length: positions.length / 3 }, (_, nozzle) => {
		const origin: Vec3 = [positions[nozzle * 3], positions[nozzle * 3 + 1], positions[nozzle * 3 + 2]];
		const corners = Array.from({ length: 8 }, (_, bits) =>
			transformPoint(matrix, [
				origin[0] + (bits & 1 ? width / 2 : -width / 2),
				origin[1] + (bits & 2 ? height / 2 : -height / 2),
				origin[2] + (bits & 4 ? length : 0),
			]),
		);
		const min = [0, 1, 2].map((axis) => Math.min(...corners.map((p) => p[axis])));
		const max = [0, 1, 2].map((axis) => Math.max(...corners.map((p) => p[axis])));
		const polygon = upright ? [0, 1, 5, 4].map((index) => [corners[index][0], corners[index][2]]) : undefined;
		return {
			kind: 'steam' as const,
			id: row.id.toString(),
			nozzle,
			state,
			min,
			max,
			polygon,
			envelope: 'maximum-jet' as const,
			occlusion: 'unclipped' as const,
			activation: state === 'active' ? 'continuous-while-loaded' : 'lifecycle-unresolved',
		};
	});
};

/**
 * @param context open install readers
 * @returns a cached template reader for steam placements, retaining lifecycle evidence separately from
 *   geometry
 */
export const createSteamHazardReader = async (context: Pick<Context, 'vfs' | 'world' | 'memoryPack'>) => {
	const pool = await context.world.stringPool(),
		reader = await context.memoryPack();
	const read = async (path: string) => {
		const file = await context.vfs.find(VfsGroup.JsonData, path);
		if (!file) {
			throw new FormatError('missing steam template input');
		}
		return file.readVerified();
	};
	const table = readInteractiveTable(await read('Data/Json/Interactive/InteractiveTable.json'), (id) =>
		pool.get(id),
	);
	const templates = new Map<string, Promise<MemoryPackValue>>();
	return async (raw: unknown) => {
		if (!isRecord(raw) || typeof raw.entityDataIdKey !== 'string') {
			throw new FormatError('invalid interactive hazard placement');
		}
		const scoped =
			Array.isArray(raw.componentProperties) &&
			raw.componentProperties.some((pair) => Array.isArray(pair) && pair[0] === STEAM.type);
		if (!raw.entityDataIdKey.includes('steam') && !scoped) {
			return [];
		}
		const id = table.templates.get(raw.entityDataIdKey);
		const path = id === undefined ? undefined : table.templatePaths.get(id);
		if (!path) {
			throw new FormatError('missing steam interactive template');
		}
		const template = templates.getOrInsertComputed(path, async () =>
			reader.decode(await read(path), 'Beyond_Gameplay_InteractiveTemplateDataForMemoryPack'),
		);
		if (typeof raw.levelLogicId !== 'string' || !/^[1-9]\d*$/.test(raw.levelLogicId)) {
			throw new FormatError('invalid steam entity id');
		}
		const row = levelInteractiveFromValue(raw, BigInt(raw.levelLogicId));
		const controlled =
			row.createState !== 0 ||
			raw.belongLevelScriptId !== '0' ||
			raw.dependencyGroupId !== '0' ||
			[raw.properties, raw.globalProperties, raw.mapProperties].some(
				(list) => Array.isArray(list) && list.length > 0,
			);
		const lifecycle = {
			createState: row.createState,
			owner: raw.belongLevelScriptId,
			group: raw.dependencyGroupId,
			progressLockCondition: raw.progressLockCondition,
			properties: raw.properties,
			globalProperties: raw.globalProperties,
			mapProperties: raw.mapProperties,
		};
		return steamHazards(await template, row, controlled ? 'unknown' : 'active').map((zone) =>
			Object.assign(zone, { lifecycle }),
		);
	};
};

/**
 * @param scripts decoded scripts that may name exported steam entities
 * @param ids decimal steam entity ids
 * @param briefs level-script parameter bindings, which can name entities through indirect inputs
 * @returns ids named by entity pointers, entity parameters or script risk/reference lists; these retain
 *   unknown lifecycle rather than proving the jet inactive
 */
export const scriptedSteamIds = (scripts: Script[], ids: ReadonlySet<string>, briefs: unknown[]) => {
	const result = new Set<string>();
	const add = (value: unknown) => {
		if ((typeof value === 'string' || typeof value === 'number') && ids.has(String(value))) {
			result.add(String(value));
		}
	};
	const visit = (value: MemoryPackValue) => {
		if (Array.isArray(value)) {
			for (const item of value) {
				visit(item);
			}
		} else if (isRecord(value)) {
			if (value.useSlotId === false) {
				add(value.logicId);
			}
			for (const item of Object.values(value)) {
				visit(item);
			}
		}
	};
	for (const script of scripts) {
		for (const node of [...script.nodes.values(), ...script.getters.values()]) {
			visit(node);
		}
	}
	for (const brief of briefs) {
		if (isRecord(brief)) {
			// script ids share the numeric namespace of placed entity ids. only entity-typed bindings count.
			for (const key of ['interactiveActiveRiskEntityIdList', 'refWorldEntityIdList']) {
				for (const id of Array.isArray(brief[key]) ? brief[key] : []) {
					add(id);
				}
			}
			for (const property of Array.isArray(brief.properties) ? brief.properties : []) {
				if (
					isRecord(property) &&
					isRecord(property.value) &&
					[13, 14].includes(Number(property.value.type))
				) {
					for (const atom of Array.isArray(property.value.valueArray) ? property.value.valueArray : []) {
						if (isRecord(atom)) {
							add(atom.valueBit64);
						}
					}
				}
			}
		}
	}
	return result;
};
