import type { DynamicController, DynamicEntity } from '@atlos/endfield-formats/endfield/dynamic-scene';
import { levelOfTag, type LevelPartition } from '@atlos/endfield-formats/endfield/level-partition';
import type { StreamAreaTable } from '@atlos/endfield-formats/endfield/stream-area';
import { compareNumbers, compareStrings } from '@atlos/endfield-install/util/compare';
import { mapPool } from '@atlos/endfield-install/util/pool';
import type { ChunkFile, WorldIndex } from '@atlos/endfield-install/world-index';

import { groupByDefined, mapDefined } from '@mary-ext/array-fns';

import { type DraftControl, sceneControl } from './scene-control.ts';

// the catalogue behind `variants <scene>`: a scene's stream areas (docs/game-data/world.md#stream-areas) and
// progression controllers (docs/game-data/scene-states.md#progressions). an area's entity count needn't
// leave out area 0's, since stream areas only add entities to it.

// #region types

/** where a stream area sits: its owning level and when the client shows it */
interface AreaLabel {
	/** level owning most of its entities, by id tag */
	levelId: string | null;
	/** shown while the camera is in no trigger */
	rootVisible: boolean;
	/**
	 * trigger zones (themselves area ids, usually without chunks of their own) whose visible slice includes
	 * this area; entering a zone replaces the root set with its slice
	 */
	shownInside: number[];
}

/** a stream area and what the static scenery of that area holds */
export interface StreamAreaInfo extends AreaLabel {
	/** the `<areaId>` of its chunk files */
	id: number;
	levelName: string | null;
	chunkFiles: number;
	/** unique entities in its chunk files */
	entities: number;
}

/** how a progression controller is labelled */
export type ProgressionKind = DynamicController['kind'];

/** one selectable progression (an outpost, a POI facility, a factory region) and its levels */
export interface SceneProgression {
	kind: ProgressionKind;
	/** settlement id, POI id or region level id, unique per kind within a map */
	key: string;
	/** level its resource groups belong to (LevelConfig id) */
	levelId: string | null;
	levelName: string | null;
	/** levels (logic-state bits) at least one group is shown at, ascending */
	levels: number[];
	/** the highest authored level, the finished world's appearance */
	defaultLevel: number;
	/** controlling entities (settlements have a main and a secondary one) */
	entities: number;
	/** resource groups shown at each level */
	groupsPerLevel: Record<number, number>;
}

/** every selectable scenery variant of a scene */
export interface SceneryVariants {
	scene: string;
	areas: StreamAreaInfo[];
	progressions: SceneProgression[];
}

/**
 * stream areas to show: `all` every area (the whole world revealed); `root` what the client shows outside any
 * trigger; a list area 0 plus exactly those areas
 */
export type AreaSelection = 'all' | 'root' | number[];

// #endregion

// #region loading

/** chunk files read at once */
const READ_CONCURRENCY = 16;

/**
 * catalogues a scene's stream areas and progression controllers. reads every non-zero-area chunk file and
 * every `fb_main` file of the scene, so it takes a few seconds
 *
 * @param world world index
 * @param scene streaming scene, e.g. `map02`
 * @returns the scene's selectable variants
 */
export const loadSceneryVariants = async (world: WorldIndex, scene: string): Promise<SceneryVariants> => {
	const [names, partition, table, chunkFiles, progressions] = await Promise.all([
		world.names(),
		world.partition(scene),
		world.streamAreas(scene),
		world.chunkFiles(),
		loadProgressions(world, scene),
	]);

	const areaFiles = groupByDefined(chunkFiles, (file) =>
		file.scene === scene && file.area !== 0 ? file.area : undefined,
	);
	const allFiles = [...areaFiles.values()].flat();
	// keep only what the tally needs, so all files' entities needn't stay in memory at once
	const perFile = await mapPool(allFiles, READ_CONCURRENCY, async (file) =>
		(await world.readChunk(file, undefined)).map(({ id, levelTag }) => ({ id, levelTag })),
	);
	const entitiesOf = new Map(allFiles.map((file, i) => [file, perFile[i]]));
	const areas: StreamAreaInfo[] = [];
	// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
	for (const [id, files] of [...areaFiles].sort((a, b) => a[0] - b[0])) {
		const seen = new Set<number>();
		const tags = new Map<number, number>();
		for (const file of files) {
			for (const entity of entitiesOf.get(file) ?? []) {
				if (!seen.has(entity.id)) {
					seen.add(entity.id);
					tags.set(entity.levelTag, (tags.get(entity.levelTag) ?? 0) + 1);
				}
			}
		}
		const { levelId, rootVisible, shownInside } = labelArea(id, tags, partition, table);
		areas.push({
			id,
			levelId,
			levelName: (levelId && names.get(levelId)) ?? null,
			rootVisible,
			shownInside,
			chunkFiles: files.length,
			entities: seen.size,
		});
	}

	return { scene, areas, progressions };
};

/**
 * @param world world index
 * @param scene streaming scene
 * @returns the scene's progression controllers with their levels named, sorted by kind then key
 */
export const loadProgressions = async (world: WorldIndex, scene: string): Promise<SceneProgression[]> => {
	const [names, levelConfigs, dynamicEntities] = await Promise.all([
		world.names(),
		world.levelConfigs(),
		world.dynamicEntities(scene),
	]);
	const byIdNum = new Map(levelConfigs.values().map((config) => [config.idNum, config.id]));
	return summarizeProgressions(dynamicEntities).map((summary) => {
		const levelId = summary.levelNum === null ? null : (byIdNum.get(summary.levelNum) ?? null);
		return labelProgression(summary, levelId, (levelId && names.get(levelId)) ?? null);
	});
};

// #endregion

// #region pure helpers

/**
 * @param id area id
 * @param tags level-tag vote counts of the area's entities, or `undefined` if none were counted
 * @param partition the map's partition, if it has levels
 * @param table the scene's stream-area table, if it has one
 * @returns the area's owning level (the tag with the most votes, earliest on ties) and visibility
 */
const labelArea = (
	id: number,
	tags: ReadonlyMap<number, number> | undefined,
	partition: LevelPartition | undefined,
	table: StreamAreaTable | undefined,
): AreaLabel => {
	let majority: number | undefined;
	let best = 0;
	for (const [tag, count] of tags ?? []) {
		if (count > best) {
			majority = tag;
			best = count;
		}
	}
	return {
		levelId: (partition && majority !== undefined && levelOfTag(partition, majority)?.id) || null,
		rootVisible: table?.rootVisible.includes(id) ?? false,
		shownInside: table ? revealingAreas(table, id) : [],
	};
};

/**
 * @param table stream-area table
 * @param area area id
 * @returns ids of areas whose trigger slice includes `area`, excluding itself
 */
const revealingAreas = (table: StreamAreaTable, area: number): number[] => {
	const ids: number[] = [];
	for (const [id, visible] of table.visibleWhileInside) {
		if (id !== area && visible.includes(area)) {
			ids.push(id);
		}
	}
	ids.sort(compareNumbers);
	return ids;
};

/**
 * @param kind progression kind
 * @param key its key within the kind
 * @returns the progression's id: `${kind}:${key}`, its scene control's id
 */
export const progressionId = (kind: ProgressionKind, key: string): string => `${kind}:${key}`;

/**
 * @param controller a decoded progression controller
 * @returns the key of the progression it drives, within its kind
 */
export const controllerKey = (controller: DynamicController): string => {
	switch (controller.kind) {
		case 'settlement': {
			return controller.settlementId;
		}
		case 'poi': {
			return controller.poiId;
		}
		case 'factoryRegion': {
			return controller.regionId;
		}
	}
};

/** a {@link SceneProgression} before its level is named */
export type ProgressionSummary = Omit<SceneProgression, 'levelId' | 'levelName'> & {
	/** LevelConfig idNum shared by its gated groups, `null` if they disagree */
	levelNum: number | null;
};

/**
 * groups progression-controlled entities by controller and collects the levels their resource groups use
 *
 * @param entities DynamicStreaming entities
 * @returns one entry per controller key, sorted by kind then key
 */
export const summarizeProgressions = (entities: Iterable<DynamicEntity>): ProgressionSummary[] => {
	const byId = new Map<
		string,
		{
			kind: ProgressionKind;
			key: string;
			entities: number;
			levelNums: Set<number>;
			perLevel: Map<number, number>;
		}
	>();
	for (const entity of entities) {
		for (const controller of entity.controllers) {
			const key = controllerKey(controller);
			const id = progressionId(controller.kind, key);
			const entry = byId.getOrInsertComputed(id, () => ({
				kind: controller.kind,
				key,
				entities: 0,
				levelNums: new Set<number>(),
				perLevel: new Map<number, number>(),
			}));
			entry.entities++;
			for (const group of entity.resourceGroups) {
				if (group.logicState === 0) {
					continue;
				}
				entry.levelNums.add(group.levelNum);
				for (const level of maskLevels(group.logicState)) {
					entry.perLevel.set(level, (entry.perLevel.get(level) ?? 0) + 1);
				}
			}
		}
	}
	const summaries = mapDefined([...byId.values()], (entry) => {
		if (entry.perLevel.size === 0) {
			return undefined;
		}
		// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
		const levels = [...entry.perLevel.keys()].sort(compareNumbers);
		return {
			kind: entry.kind,
			key: entry.key,
			levels,
			defaultLevel: levels.at(-1)!,
			entities: entry.entities,
			groupsPerLevel: Object.fromEntries(levels.map((level) => [level, entry.perLevel.get(level) ?? 0])),
			levelNum: entry.levelNums.size === 1 ? [...entry.levelNums][0] : null,
		};
	});
	summaries.sort((a, b) => compareStrings(a.kind, b.kind) || compareStrings(a.key, b.key));
	return summaries;
};

/**
 * @param summary a progression summary
 * @param levelId its level's LevelConfig id
 * @param levelName its level's display name
 * @returns the summary as a catalogue entry
 */
export const labelProgression = (
	summary: ProgressionSummary,
	levelId: string | null,
	levelName: string | null,
): SceneProgression => ({
	kind: summary.kind,
	key: summary.key,
	levelId,
	levelName,
	levels: summary.levels,
	defaultLevel: summary.defaultLevel,
	entities: summary.entities,
	groupsPerLevel: summary.groupsPerLevel,
});

/**
 * @param kind the progression's control kind
 * @param id its control id
 * @param name its display name
 * @param levels the selectable levels, ascending
 * @param initial the default level
 * @param assumption what the default rests on
 * @returns its control
 */
export const progressionControl = (
	kind: 'settlement' | 'poi' | 'factoryRegion' | 'facility' | 'doodadGroups' | 'doodadGrade',
	id: string,
	name: string,
	levels: readonly number[],
	initial: number,
	assumption: string,
): DraftControl => {
	// facility form numbers are list positions, not upgrade levels
	// (docs/game-data/scene-states.md#facility-visual-forms)
	const unit = kind === 'facility' ? 'Visual form' : kind === 'doodadGroups' ? 'Group level' : 'Level';
	return sceneControl({
		kind,
		id,
		name,
		values: levels.map((value) => ({ value, label: `${unit} ${value}` })),
		default: initial,
		assumption,
	});
};

/** @returns the bit indices set in a LogicState mask, ascending */
export const maskLevels = (mask: number): number[] => {
	const levels: number[] = [];
	for (let bit = 0; bit < 32; bit++) {
		if ((mask >>> bit) & 1) {
			levels.push(bit);
		}
	}
	return levels;
};

/**
 * @param variants the scene's variants
 * @param table its stream-area table, for `root`
 * @param selection the areas to show
 * @returns area ids to load, always including 0
 */
export const selectedAreas = (
	variants: SceneryVariants,
	table: StreamAreaTable | undefined,
	selection: AreaSelection,
): Set<number> => {
	const ids = new Set<number>([0]);
	if (selection === 'all') {
		for (const area of variants.areas) {
			ids.add(area.id);
		}
	} else if (selection === 'root') {
		for (const id of table?.rootVisible ?? []) {
			ids.add(id);
		}
	} else {
		for (const id of selection) {
			ids.add(id);
		}
	}
	return ids;
};

/**
 * @param files candidate InitChunkData files (any scenes)
 * @param scene streaming scene
 * @param areas area ids to show, from {@link selectedAreas}
 * @returns the scene's files belonging to those areas, in input order
 */
export const resolveChunkFiles = (
	files: readonly ChunkFile[],
	scene: string,
	areas: ReadonlySet<number>,
): ChunkFile[] => {
	return files.filter((file) => file.scene === scene && areas.has(file.area));
};

// #endregion
