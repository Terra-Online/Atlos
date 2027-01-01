import { FormatError } from '@endfield/formats/binary/binary-reader';
import { readChunkLights, type ChunkLight } from '@endfield/formats/endfield/chunk-lights';
import {
	dynamicResourceSlice,
	readDynamicScene,
	type DynamicDataRef,
	type DynamicEcs,
	type DynamicEffect,
	type DynamicEntity as DynamicSceneEntity,
	type DynamicGate,
	type DynamicGrid,
	type DynamicModel,
	type DynamicVariable,
	type ExtraSceneSlot,
	type SludgeCoreLink,
} from '@endfield/formats/endfield/dynamic-scene';
import {
	parseDynamicChunk,
	readChunkEntitiesByGroup,
	type ChunkEntity,
} from '@endfield/formats/endfield/init-chunk-data';
import { cellOf, levelOfCell, type LevelPartition } from '@endfield/formats/endfield/level-partition';
import { parseStreamingChunk, DECAL_MATERIAL_KEY } from '@endfield/formats/endfield/streaming-chunk-data';
import { unpackHgPayload } from '@endfield/formats/hg/payload';
import type { Context } from '@endfield/install/context';
import { mapPool } from '@endfield/install/util/pool';
import { type Vfs, VfsGroup } from '@endfield/install/vfs';
import type { RowPath } from '@endfield/noclip-format/instances';

import { mapDefined, partition as partitionArray, range } from '@mary-ext/array-fns';

import type { MemoCache } from '../../ir/cache.ts';
import {
	readViewStates,
	settledPose,
	testedValues,
	type ViewStates,
} from '../interactives/view-state-poses.ts';
import type { PrefabPose } from '../prefabs/prefab.ts';
import {
	allOf,
	gateCondition,
	type Alternatives,
	type GameCondition,
	type GameState,
} from '../state/game-state.ts';
import { sceneStateControl } from '../state/scene-conditions.ts';
import {
	type Visibility,
	type DraftControl,
	sceneControl,
	scriptControl,
	streamAreaControl,
	switchValues,
	SWITCH_VALUES,
} from '../state/scene-control.ts';
import { controllerKey, progressionId } from '../state/scenery-variants.ts';

import {
	collectWaterPipes,
	type DrivenWaterPipe,
	noteWaterPipeConditions,
	waterPipeLooks,
} from './water-pipes.ts';

// the scene's DynamicStreaming content (apps/noclip/docs/packing/prefabs-and-interactives.md#dynamic-structures): the
// `fb_main` files list resource owners, each owner's resource groups name rows of prefab placements or ECS
// groups, and every row loads under its owner's and group's gates, controllers, scene states and stream
// areas. `loadDynamicStructures` reads the owners, claims the blight variables, notes every condition, gates
// and places each owner's rows, then decodes the ECS groups those rows reference.

/** `EDynamicSceneEntityType.Tree`: harvestable trees, whose logic state is standing or felled */
const TREE_ENTITY = 19;
/** Painting-scroll completion stores 1 in the related map variables. */
const RESTORED_PAINTING_STATE = 1;

type PaintingVariables = { mapId: number; keys: ReadonlySet<number> };
type PaintingPose = { control: string; value: number };

/** a prefab placement and its owning level */
export interface StructureModel {
	model: DynamicModel;
	levelTag: number;
	source: string;
	/** the level logic id of the interactive it draws, absent for other placements */
	logicId?: string;
	/**
	 * the id of the resource owner placing it: its global id, which level scripts address it by, else
	 * `<grid>:<ordinal>`. absent for other placements
	 */
	owner?: string;
	visibility: Visibility;
	/** the pose to draw the prefab in, `null` for the saved one */
	pose: PrefabPose | null;
	/** A scroll-driven model's restored pose and its scene-control value. Null marks its other poses. */
	painting?: PaintingPose | null;
	/** whether the placement starts locked, drawing its model's locked look; absent for placements without locks */
	locked?: boolean;
	/** the `fb_main` grid storing the row, whose level sets its load distance; absent for other placements */
	grid?: number;
	/**
	 * for an effect row, the near and far grids its LOD proxy follows, which pick its effect LOD band; absent
	 * for other placements
	 */
	lodGrids?: [near: number, far: number];
	/**
	 * the path the placement rides as a whole (an auto-moving platform and the effects on it), as offsets from
	 * where it's placed; absent for one that stays put
	 */
	ride?: RowPath;
}

/** an ECS entity of a dynamic structure */
export interface DynamicEntity {
	entity: ChunkEntity;
	/** a rect decal's material key, from its chunk's `fb_streaming` payload; `null` for other entities */
	decalMaterial: bigint | null;
	visibility: Visibility;
	/** the coarsest `fb_main` grid referencing the entity's group, whose level sets its load distance */
	grid: number;
}

/** a spray-clearable sludge patch (`SludgeComp`) and its visibility */
export interface DynamicSludge {
	patch: SludgeCoreLink;
	tag: number;
	visibility: Visibility;
	/** the owner's `fb_main` grid id */
	grid: number;
}

/** structures and their visibility decoded from dynamic resources */
export interface DynamicStructures {
	entities: DynamicEntity[];
	/** local lights in the ECS groups, under their structure's visibility */
	lights: { light: ChunkLight; visibility: Visibility }[];
	/** spray-clearable sludge patches (`SludgeComp`), under their blight core's visibility */
	sludges: DynamicSludge[];
	/** script, logic, harvest and blight controls; other load gates read controls of the game state instead */
	controls: DraftControl[];
	/** MapConfig scene state indices the visibility expressions require, as `sceneStateControl` controls */
	sceneStates: Set<number>;
	/** stream areas the visibility expressions require, as `streamAreaControl` controls */
	areas: Set<number>;
	/** slots for separately stored scenes (Dijiang cabins), one per distinct slot, with the first owner's id */
	slots: { id: string; slot: ExtraSceneSlot }[];
	models: StructureModel[];
	/**
	 * by blight core logic id (erosion and sludge cores), the control values its blight loads under, which the
	 * core itself follows
	 */
	erosionCores: Map<string, Alternatives>;
	/** selections and exclusions, for the pack report */
	counts: Record<string, number>;
}

/**
 * resolves dynamic scenery and preserves progression masks, load gates and manual script/state gates
 *
 * @param context install readers
 * @param scene streaming scene id
 * @param partition level ownership, when available
 * @param game the scene's game state; the load gates' conditions are noted in it and read its controls
 * @param options.includeEcs whether to decode ECS entity/light chunks (default `true`); pass `false` when
 *   only placed prefabs and controls are needed
 * @param options.painting optional source-linked scroll variables to settle for a repaired routing snapshot
 * @returns ECS renderers and prefab placements, deduplicated by their stored resource references
 * @throws {FormatError} if a selected resource has no grid, chunk or group
 */
const DYNAMIC_STRUCTURES_ENTRY = new URL(import.meta.url);
const VIEW_STATE_POSES_ENTRY = new URL('../interactives/view-state-poses.ts', import.meta.url);

export const loadDynamicStructures = async (
	context: Pick<Context, 'vfs' | 'memoryPack' | 'world' | 'resolver'>,
	scene: string,
	partition: LevelPartition | undefined,
	game: GameState,
	options?: { includeEcs?: boolean; cache?: MemoCache | null; painting?: PaintingVariables },
): Promise<DynamicStructures> => {
	const cache = options?.cache ?? null;
	const files = new DynamicFiles(context, scene);
	const { grids, owners } = await files.readOwners();
	const blights = claimBlights(owners, game);
	const waterPipes = collectWaterPipes(owners);
	const driven = await drivenViewStates(context, owners, blights, cache, options?.painting);
	noteOwnerConditions(game, owners, blights, driven);
	noteWaterPipeConditions(game, waterPipes);

	const pass = new OwnerPass(context, {
		game,
		partition,
		grids,
		owners: owners.length,
		blights,
		driven,
		waterPipes,
	});
	for (const owner of owners) {
		// oxlint-disable-next-line no-await-in-loop -- owners in order; poses are cached per model and value
		await pass.place(owner);
	}
	const decoded =
		options?.includeEcs === false
			? { entities: new Map<number, DynamicEntity>(), lights: new Map() }
			: await files.readEcsGroups(pass.ecsGroups, pass.result.counts, cache);
	return pass.finish(decoded);
};

// #region blight

/** `ErosionCoreComponent.STATE_EROSION_DIE`: the core is destroyed and its blight cleansed */
const CORE_DESTROYED = 2;
/** `CompareOperator.Equal` */
const EQUAL = 0;
/** `CompareOperator.NotEqual` */
const NOT_EQUAL = 1;
/**
 * blight control values. present stands for an erosion root's variable other than 2 and a sludge patch's at
 * 0; the variable unset, under which the blight doesn't load either, isn't a value
 */
const BLIGHT_PRESENT = 0;
const BLIGHT_CLEANSED = 1;

/** a blight patch's core and the load gate that shows the patch until the core is destroyed */
interface BlightLink {
	/** the core's level-data logic id */
	core: bigint;
	/** where to name the blight after */
	position: readonly [number, number, number];
	gate: DynamicGate;
}

/** a blight patch's link to its core, and the control its variable is claimed for */
interface Blight {
	link: BlightLink;
	control: DraftControl;
}

/**
 * @returns an erosion root's or sludge patch's core and its load gate on the core; `null` for other entities,
 *   and for a patch gated some other way (left to its variable's control)
 */
const blightLink = (entity: DynamicSceneEntity): BlightLink | null => {
	const { erosionCore, sludgeCore } = entity;
	const link = erosionCore ?? sludgeCore;
	if (link === null) {
		return null;
	}
	const gate = entity.gates.find((candidate) => {
		if (candidate.kind !== 'mapVar') {
			return false;
		}
		if (erosionCore !== null) {
			return candidate.compare === NOT_EQUAL && candidate.value === CORE_DESTROYED;
		}
		return candidate.compare === EQUAL && candidate.value === 0;
	});
	return gate === undefined ? null : { core: link.id, position: link.position, gate };
};

/**
 * @param id the control id of the blight's variable
 * @param position its core's position
 * @returns the control of one blight and its core: its variable, told apart only as the core destroyed or not
 */
const blightControl = (id: string, position: readonly [number, number, number]): DraftControl =>
	sceneControl({
		kind: 'mapVar',
		id,
		name: 'Blight core',
		position,
		values: [
			{ value: BLIGHT_PRESENT, label: 'present' },
			{ value: BLIGHT_CLEANSED, label: 'cleansed' },
		],
		default: BLIGHT_CLEANSED,
		assumption: 'cleansed, as in a finished world: its core destroyed',
	});

/**
 * gives each blight's variable a control describing it, claimed before the other gates are noted
 *
 * @param owners the scene's resource owners
 * @param game the scene's game state; the variables are claimed in it
 * @returns by blight patch, its link and control
 */
const claimBlights = (
	owners: readonly DynamicSceneEntity[],
	game: GameState,
): Map<DynamicSceneEntity, Blight> => {
	const blights = new Map<DynamicSceneEntity, Blight>();
	for (const entity of owners) {
		const link = blightLink(entity);
		const condition = link === null ? null : gateCondition(link.gate);
		if (link === null || condition?.kind !== 'mapVar') {
			continue;
		}
		const id = game.claimVariable(condition);
		if (id !== null) {
			blights.set(entity, { link, control: blightControl(id, link.position) });
		}
	}
	return blights;
};

// #endregion

// #region variables

/** an entity whose view states a variable drives */
interface DrivenViewStates {
	variable: DynamicVariable;
	states: ViewStates;
	/** the `state` values the view states tell apart */
	values: number[];
	painting: boolean;
}

/**
 * @param variable a variable an entity reads
 * @param value one of its values
 * @returns the condition that it holds that value, named as load gates name the variable, so both read one
 *   control
 */
const variableIs = (variable: DynamicVariable, value: number): GameCondition =>
	variable.kind === 'mapVar'
		? { kind: 'mapVar', mapId: String(variable.mapId), name: `#${variable.key}`, compare: 0, target: value }
		: { kind: 'globalVar', name: `#${variable.key}`, compare: 0, target: value };

/**
 * finds the entities whose view states a variable drives
 * (docs/game-data/scene-states.md#view-states-on-dynamic-entities): a view-state controller of the current
 * version and a variable, whose value the state machine reads as `state`. an entity with several variables is
 * driven by its first; a controller file that's missing, can't be read or tests no `state` value leaves its
 * entity as saved
 *
 * @param context install readers
 * @param owners the scene's dynamic entities
 * @param blights entities whose variable a blight control holds, left out
 * @param painting source-linked variables with an authored restoration state
 * @returns by entity, its variable, view states and the `state` values they tell apart
 */
/** DynamicStreaming files and view-state controllers read concurrently */
const READ_CONCURRENCY = 16;

const drivenViewStates = async (
	context: Pick<Context, 'vfs' | 'memoryPack'>,
	owners: readonly DynamicSceneEntity[],
	blights: ReadonlyMap<DynamicSceneEntity, unknown>,
	cache: MemoCache | null,
	painting?: PaintingVariables,
): Promise<Map<DynamicSceneEntity, DrivenViewStates>> => {
	const candidates: { entity: DynamicSceneEntity; model: string; variable: DynamicVariable }[] = [];
	const uniqueModels = new Set<string>();
	for (const entity of owners) {
		const model = entity.viewState?.oldVersion === false ? entity.viewState.model : null;
		const [variable] = entity.variables;
		if (model === null || variable === undefined || blights.has(entity)) {
			continue;
		}
		candidates.push({ entity, model, variable });
		uniqueModels.add(model);
	}
	const modelList = [...uniqueModels];
	let fp: string | null = null;
	let jsonHash: string | null = null;
	if (cache !== null && modelList.length > 0) {
		[fp, jsonHash] = await Promise.all([
			cache.fingerprint(VIEW_STATE_POSES_ENTRY),
			context.vfs.group(VfsGroup.JsonData).then((g) => g.catalogHash),
		]);
	}
	const loaded = await mapPool(modelList, READ_CONCURRENCY, async (model) => {
		const memoKey =
			cache === null || fp === null || jsonHash === null
				? null
				: cache.keyWith(fp, { kind: 'viewStates', model, jsonHash });
		if (memoKey !== null) {
			const recalled = await cache!.recallValue<{ states: ViewStates | null }>(memoKey);
			if (recalled !== undefined) {
				return recalled.states;
			}
		}
		const states = await readViewStates(context, { model, source: model }).catch((error: unknown) => {
			if (!(error instanceof FormatError)) {
				throw error;
			}
			return null;
		});
		if (memoKey !== null) {
			await cache!.rememberValue(memoKey, { states });
		}
		return states;
	});
	const files = new Map(modelList.map((model, i) => [model, loaded[i]]));
	const driven = new Map<DynamicSceneEntity, DrivenViewStates>();
	for (const { entity, model, variable } of candidates) {
		const states = files.get(model);
		if (!states) continue;
		const values = testedValues(states, 'state');
		const restored = variable.kind === 'mapVar' && variable.mapId === painting?.mapId &&
			painting.keys.has(variable.key);
		// Some controllers compare only against 0. Their nonzero branch settles the activated pose.
		if (restored && !values.includes(RESTORED_PAINTING_STATE)) values.push(RESTORED_PAINTING_STATE);
		if (values.length > 0) driven.set(entity, { variable, states, values, painting: restored });
	}
	return driven;
};

/**
 * a variable sets a controller-less entity's level too, which selects its groups by their logic-state bits
 *
 * @param entity a resource owner's entity
 * @param mask a resource group's logic-state bits
 * @param blights entities whose variable a blight control holds, left out
 * @returns the condition that the entity's variable selects the group, or `null` if no variable selects it
 */
const levelCondition = (
	entity: DynamicSceneEntity,
	mask: number,
	blights: ReadonlyMap<DynamicSceneEntity, unknown>,
): GameCondition | null => {
	const [variable] = entity.variables;
	if (
		variable === undefined ||
		entity.controllers.length > 0 ||
		entity.entityType === TREE_ENTITY ||
		blights.has(entity)
	) {
		return null;
	}
	const [bits, others] = partitionArray(range(0, 32), (bit) => ((mask >>> bit) & 1) !== 0);
	// a mask of most levels reads as "none of the others", keeping the variable's values few
	if (bits.length <= 16) {
		return { kind: 'any', reverse: false, conditions: bits.map((bit) => variableIs(variable, bit)) };
	}
	return { kind: 'any', reverse: true, conditions: others.map((bit) => variableIs(variable, bit)) };
};

/** notes in the game state every condition the owners' load gates, view states and levels read */
const noteOwnerConditions = (
	game: GameState,
	owners: readonly DynamicSceneEntity[],
	blights: ReadonlyMap<DynamicSceneEntity, Blight>,
	driven: ReadonlyMap<DynamicSceneEntity, DrivenViewStates>,
): void => {
	game.note(
		owners.flatMap((entity) => {
			const blight = blights.get(entity)?.link.gate;
			return mapDefined(entity.gates, (gate) => (gate === blight ? undefined : gateCondition(gate)));
		}),
	);
	game.note(
		driven
			.values()
			.flatMap(({ variable, values }) => values.map((v) => variableIs(variable, v)))
			.toArray(),
	);
	game.note(
		owners.flatMap((entity) =>
			mapDefined(entity.resourceGroups, (group) =>
				group.logicState === 0 ? undefined : (levelCondition(entity, group.logicState, blights) ?? undefined),
			),
		),
	);
};

// #endregion

// #region files

/** by `fb_init` chunk key and group index, when an ECS group loads and the coarsest grid referencing it */
type EcsGroups = Map<string, Map<number, { visibility: Visibility; grid: number }>>;

/** a scene's DynamicStreaming files */
export class DynamicFiles {
	readonly #vfs: Vfs;
	readonly #world: Context['world'];
	readonly #prefix: string;

	constructor({ vfs, world }: Pick<Context, 'vfs' | 'world'>, scene: string) {
		this.#world = world;
		this.#vfs = vfs;
		this.#prefix = `Data/DynamicStreaming/PC/Scene/${scene}/`;
	}

	#read(name: string): Promise<Uint8Array> {
		return this.#vfs.read(VfsGroup.DynamicStreaming, `${this.#prefix}${name}`);
	}

	#readPayload(name: string): Promise<Uint8Array> {
		return this.#vfs.read(VfsGroup.DynamicStreaming, `${this.#prefix}${name}`, { verify: false });
	}

	/**
	 * @returns the resource grids by id and the resource owners, from the `fb_main` files in name order
	 * @throws {FormatError} on a grid id two files share
	 */
	async readOwners(): Promise<{ grids: Map<number, DynamicGrid>; owners: DynamicSceneEntity[] }> {
		const names = (await this.#vfs.group(VfsGroup.DynamicStreaming)).catalog
			.names()
			.filter((name) => name.startsWith(`${this.#prefix}fb_main_`))
			.map((name) => name.slice(this.#prefix.length))
			.toArray();
		names.sort();
		const perFile = await mapPool(names, READ_CONCURRENCY, async (name) =>
			readDynamicScene(await this.#read(name), await this.#world.modelStride()),
		);
		const grids = new Map<number, DynamicGrid>();
		const owners: DynamicSceneEntity[] = [];
		for (const decoded of perFile) {
			for (const grid of decoded.grids) {
				if (grids.has(grid.id)) {
					throw new FormatError(`duplicate dynamic grid ${grid.id}`);
				}
				grids.set(grid.id, grid);
			}
			owners.push(...decoded.entities);
		}
		return { grids, owners };
	}

	/** Read a dynamic ECS chunk together with the stream that owns its object IDs. */
	async readEcsChunk(key: string) {
		const [init, stream] = await Promise.all([
			this.#read(`fb_init_${key}.bytes`),
			this.#read(`fb_streaming_${key}.bytes`),
		]);
		return { init: unpackHgPayload(init), stream: unpackHgPayload(stream) };
	}

	/**
	 * decodes the referenced ECS groups' entities and lights, each under every row's visibility that loads it
	 *
	 * @param groups the referenced groups
	 * @param counts the report's counts; `ecsGroups` is added to
	 * @returns the entities and lights by id, in chunk and group order
	 * @throws {FormatError} if a chunk lacks a referenced group
	 */
	async readEcsGroups(
		groups: EcsGroups,
		counts: Record<string, number>,
		cache: MemoCache | null = null,
	): Promise<{
		entities: Map<number, DynamicEntity>;
		lights: Map<number, { light: ChunkLight; visibility: Visibility }>;
	}> {
		const fp = cache === null ? null : await cache.fingerprint(DYNAMIC_STRUCTURES_ENTRY);
		const dynGroup = cache === null ? null : await this.#vfs.group(VfsGroup.DynamicStreaming);
		type DecodedGroup = {
			entities: { entity: ChunkEntity; decalMaterial: bigint | null }[];
			lights: ChunkLight[];
		};
		const perChunk = await mapPool([...groups], READ_CONCURRENCY, async ([key, indices]) => {
			const entries = [...indices];
			const groupIds = entries.map(([index]) => index);
			let memoKey: string | null = null;
			if (cache !== null && fp !== null && dynGroup !== null) {
				const initEntry = dynGroup.catalog.get(`${this.#prefix}fb_init_${key}.bytes`);
				const streamEntry = dynGroup.catalog.get(`${this.#prefix}fb_streaming_${key}.bytes`);
				if (initEntry !== undefined && streamEntry !== undefined) {
					memoKey = cache.keyWith(fp, {
						kind: 'dynamicEcsChunk',
						initMd5: initEntry.dataMd5,
						streamMd5: streamEntry.dataMd5,
						groupIds,
					});
				}
			}
			let decoded: DecodedGroup[] | undefined =
				memoKey === null ? undefined : await cache!.recallValue<DecodedGroup[]>(memoKey);
			if (decoded === undefined) {
				const [init, streaming] = await Promise.all([
					this.#readPayload(`fb_init_${key}.bytes`),
					this.#readPayload(`fb_streaming_${key}.bytes`),
				]);
				const initPayload = unpackHgPayload(init);
				const streamingPayload = unpackHgPayload(streaming);
				const chunk = parseDynamicChunk(initPayload, streamingPayload);
				const chunkLights = new Map(readChunkLights(chunk).map((light) => [light.id, light]));
				// the streaming payload binds rect decals' materials as StreamingChunkData does
				let streamingChunk: ReturnType<typeof parseStreamingChunk> | null = null;
				const decalMaterial = (id: number): bigint | null => {
					streamingChunk ??= parseStreamingChunk(streamingPayload);
					return streamingChunk.assetProperty(id, DECAL_MATERIAL_KEY) ?? null;
				};
				const selected = groupIds.map((index) => {
					const group = chunk.groups[index];
					if (!group) {
						throw new FormatError(`missing ECS group ${key}/${index}`);
					}
					return group;
				});
				const entitiesByGroup = readChunkEntitiesByGroup(chunk, selected);
				decoded = selected.map((group, i) => {
					const groupEntities = entitiesByGroup[i].map((entity) => ({
						entity,
						decalMaterial: entity.decal === null ? null : decalMaterial(entity.id),
					}));
					const groupLights: ChunkLight[] = [];
					for (const id of group.ids) {
						const light = chunkLights.get(id);
						if (light !== undefined) {
							groupLights.push(light);
						}
					}
					return { entities: groupEntities, lights: groupLights };
				});
				if (memoKey !== null) {
					await cache!.rememberValue(memoKey, decoded);
				}
			}
			return decoded.map((group, i) => {
				const [, { visibility, grid }] = entries[i];
				return { entities: group.entities, lights: group.lights, visibility, grid };
			});
		});

		const entities = new Map<number, DynamicEntity>();
		const lights = new Map<number, { light: ChunkLight; visibility: Visibility }>();
		for (const decodedGroups of perChunk) {
			for (const { entities: groupEntities, lights: groupLights, visibility, grid } of decodedGroups) {
				counts.ecsGroups++;
				for (const { entity, decalMaterial } of groupEntities) {
					const placed = entities.getOrInsertComputed(entity.id, () => ({
						entity,
						decalMaterial,
						visibility: { alternatives: [] },
						grid,
					}));
					placed.visibility.alternatives.push(...visibility.alternatives);
					if (grid >>> 16 > placed.grid >>> 16) {
						placed.grid = grid;
					}
				}
				for (const light of groupLights) {
					lights
						.getOrInsertComputed(light.id, () => ({ light, visibility: { alternatives: [] } }))
						.visibility.alternatives.push(...visibility.alternatives);
				}
			}
		}
		return { entities, lights };
	}
}

// #endregion

// #region owners

/** the install readers the owner pass needs, for view-state poses */
type OwnerContext = Pick<Context, 'vfs' | 'memoryPack' | 'world' | 'resolver'>;

/** what the owner pass reads of the scene */
interface OwnerScene {
	game: GameState;
	partition: LevelPartition | undefined;
	grids: ReadonlyMap<number, DynamicGrid>;
	/** how many resource owners the scene has */
	owners: number;
	blights: ReadonlyMap<DynamicSceneEntity, Blight>;
	driven: ReadonlyMap<DynamicSceneEntity, DrivenViewStates>;
	waterPipes: ReadonlyMap<DynamicSceneEntity, DrivenWaterPipe>;
}

/** gates each owner's resource groups and places their rows, in owner order */
class OwnerPass {
	readonly result: DynamicStructures = {
		entities: [],
		lights: [],
		sludges: [],
		models: [],
		controls: [],
		sceneStates: new Set(),
		areas: new Set(),
		slots: [],
		erosionCores: new Map(),
		counts: { owners: 0, ecsGroups: 0, models: 0, effects: 0 },
	};
	/** the ECS groups the rows reference */
	readonly ecsGroups: EcsGroups = new Map();
	readonly #context: OwnerContext;
	readonly #scene: OwnerScene;
	/** the controls the owners need, by id in first-use order */
	readonly #controls = new Map<string, DraftControl>();
	/** placed prefabs by row key */
	readonly #models = new Map<string, StructureModel>();
	/** by grid, how many owners without a global id it has had, which ids the next one */
	readonly #ordinals = new Map<number, number>();
	/** by model and value, the pose the state machine settles in with `state` at that value */
	readonly #settled = new Map<string, Promise<Awaited<ReturnType<typeof settledPose>> | null>>();

	constructor(context: OwnerContext, scene: OwnerScene) {
		this.#context = context;
		this.#scene = scene;
		this.result.counts.owners = scene.owners;
		this.result.counts.viewStateEntities = scene.driven.size;
		this.result.counts.viewStatesUnsettled = 0;
	}

	/** gates an owner's resource groups and places their rows */
	async place(entity: DynamicSceneEntity): Promise<void> {
		const { game, partition, grids, blights } = this.#scene;
		const ordinal = this.#ordinals.get(entity.grid) ?? 0;
		this.#ordinals.set(entity.grid, ordinal + 1);
		// level scripts address script-controlled entities by their global id, which holds across builds
		const owned = entity.uid === null ? `${entity.grid}:${ordinal}` : String(entity.uid);
		// a slot is stored on two entities with identical components
		const { extraScene } = entity;
		if (
			extraScene !== null &&
			!this.result.slots.some(({ slot }) => slot.position.every((v, i) => v === extraScene.position[i]))
		) {
			this.result.slots.push({ id: owned, slot: extraScene });
		}
		const blight = blights.get(entity);
		let gates = entity.gates.reduce<Alternatives>(
			(partial, gate) =>
				gate === blight?.link.gate ? partial : allOf(partial, game.requirements(gateCondition(gate))),
			[[]],
		);
		if (blight !== undefined) {
			this.#controls.set(blight.control.id, blight.control);
			gates = allOf(gates, [[{ control: blight.control.id, mask: 1 << BLIGHT_PRESENT }]]);
			this.result.erosionCores.set(String(blight.link.core), gates);
		}
		if (
			entity.sludgeCore !== null &&
			entity.sludgeCore.sludgeSize > 0 &&
			entity.sludgeCore.materialHash !== 0n &&
			entity.sludgeCore.textureHash !== 0n
		) {
			const patch = entity.sludgeCore;
			const cell = cellOf(patch.position[0], patch.position[2]);
			const tag = partition === undefined ? 0 : (levelOfCell(partition, cell.x, cell.z)?.tag ?? 0);
			let alternatives = gates;
			if (entity.states.length > 0) {
				for (const index of entity.states) {
					this.result.sceneStates.add(index);
				}
				alternatives = allOf(
					alternatives,
					entity.states.map((index) => [{ control: sceneStateControl(index), mask: 2 }]),
				);
			}
			if (entity.areas.length > 0 && !entity.areas.includes(0)) {
				for (const area of entity.areas) {
					this.result.areas.add(area);
				}
				alternatives = allOf(
					alternatives,
					entity.areas.map((area) => [{ control: streamAreaControl(area), mask: 2 }]),
				);
			}
			this.result.sludges.push({
				patch,
				tag,
				visibility: { alternatives },
				grid: entity.grid,
			});
		}
		for (const group of entity.resourceGroups) {
			const ref = group.resources;
			// LodGridResource chains swap between LOD 0 (near prefab/detail) and coarser LOD 1/2 stand-ins (far
			// ECS/farmod); keep only the finest present LOD so they don't draw on top of each other
			if (ref.count === 0 || (group.lod !== null && group.lod > 0)) {
				continue;
			}
			const tag = partition?.levels.find((level) => level.idNum === group.levelNum)?.tag ?? 0;
			const alternatives = this.#groupAlternatives(entity, { owned, group, tag, gates });
			const grid = grids.get(ref.grid);
			if (!grid) {
				throw new FormatError(`missing dynamic grid ${ref.grid}`);
			}
			switch (ref.type) {
				// effect rows place prefabs like model rows, from their own vector
				case 5:
				case 6: {
					// oxlint-disable-next-line no-await-in-loop -- rows in order; poses are cached
					await this.#placeModels(entity, { ref, grid, tag, alternatives, owned });
					break;
				}
				case 7: {
					this.#noteEcsGroups(dynamicResourceSlice(grid.ecs, ref), ref.grid, alternatives);
					break;
				}
				default: {
					throw new FormatError(`unsupported dynamic resource type ${ref.type}`);
				}
			}
		}
	}

	/**
	 * @returns when one of an owner's resource groups loads: the owner's gates, its script switch, the group's
	 *   logic-state bits by whatever sets them, and the owner's and group's scene states and stream areas
	 */
	#groupAlternatives(
		entity: DynamicSceneEntity,
		options: {
			owned: string;
			group: DynamicSceneEntity['resourceGroups'][number];
			tag: number;
			gates: Alternatives;
		},
	): Alternatives {
		const { game, blights } = this.#scene;
		const { logicState } = options.group;
		let alternatives = options.gates;
		if (entity.scriptDefaultLoad !== null) {
			this.#addSwitch('script', scriptControl(options.owned), entity.scriptDefaultLoad);
			alternatives = allOf(alternatives, [[{ control: scriptControl(options.owned), mask: 2 }]]);
		}
		if (logicState !== 0) {
			const controller = entity.controllers[0];
			const level = levelCondition(entity, logicState, blights);
			if (controller) {
				alternatives = allOf(alternatives, [
					[{ control: progressionId(controller.kind, controllerKey(controller)), mask: logicState }],
				]);
			} else if (entity.entityType === TREE_ENTITY) {
				alternatives = allOf(alternatives, [
					[{ control: this.#harvestControl(options.tag), mask: logicState }],
				]);
			} else if (level !== null) {
				alternatives = allOf(alternatives, game.requirements(level));
			} else if ((logicState & 1) === 0) {
				const id = `logic:${options.owned}:${logicState}`;
				this.#addSwitch('logic', id, false);
				alternatives = allOf(alternatives, [[{ control: id, mask: 2 }]]);
			}
		}
		// visible-state lists hold MapConfig scene state indices; the entity and the group each need one of
		// theirs active
		for (const states of [entity.states, options.group.states]) {
			if (states.length === 0) {
				continue;
			}
			for (const index of states) {
				this.result.sceneStates.add(index);
			}
			alternatives = allOf(
				alternatives,
				states.map((index) => [{ control: sceneStateControl(index), mask: 2 }]),
			);
		}
		// visible-area lists hold stream areas, shown while the camera is in a trigger zone listing one; area 0
		// is shown everywhere
		for (const areas of [entity.areas, options.group.areas]) {
			if (areas.length === 0 || areas.includes(0)) {
				continue;
			}
			for (const area of areas) {
				this.result.areas.add(area);
			}
			alternatives = allOf(
				alternatives,
				areas.map((area) => [{ control: streamAreaControl(area), mask: 2 }]),
			);
		}
		return alternatives;
	}

	/** registers a script or logic switch the first time it's needed */
	#addSwitch(kind: 'script' | 'logic', id: string, enabled: boolean): void {
		if (this.#controls.has(id)) {
			return;
		}
		let assumption = 'no recovered controller, so off';
		if (kind === 'script') {
			assumption = enabled
				? 'authored to load until a script hides it'
				: 'loads only when a level script shows it';
		}
		this.#controls.set(
			id,
			sceneControl({ kind, id, name: id, values: SWITCH_VALUES, default: Number(enabled), assumption }),
		);
	}

	/**
	 * bit 0 standing, bit 1 the stump: the player fells each tree at runtime, so one control per level previews
	 * them all
	 *
	 * @returns the id of the level's harvest control, registered the first time
	 */
	#harvestControl(tag: number): string {
		const id = `harvest:${tag}`;
		this.#controls.getOrInsertComputed(id, () =>
			sceneControl({
				kind: 'harvest',
				id,
				name: 'Harvestable trees',
				values: switchValues('standing', 'felled'),
				default: 0,
				assumption: 'standing, as before the player fells them',
			}),
		);
		return id;
	}

	/**
	 * places a group's model or effect rows. a model whose view states a variable drives is placed once per
	 * value its state machine tells apart, posed as it settles there, and as saved for the other values
	 */
	async #placeModels(
		entity: DynamicSceneEntity,
		rows: {
			ref: DynamicDataRef;
			grid: DynamicGrid;
			tag: number;
			alternatives: Alternatives;
			/** the owner's global id */
			owned: string;
		},
	): Promise<void> {
		const { ref, grid, tag, alternatives, owned } = rows;
		const { game } = this.#scene;
		const effect = ref.type === 6;
		const models: (DynamicModel | DynamicEffect)[] = dynamicResourceSlice(
			effect ? grid.effects : grid.models,
			ref,
		);
		if (effect) {
			this.result.counts.effects += models.length;
		}
		const pipe = effect ? undefined : this.#scene.waterPipes.get(entity);
		const view = effect || pipe !== undefined ? undefined : this.#scene.driven.get(entity);
		const sharedLooks: { suffix: string; when: Alternatives; pose: PrefabPose | null; painting?: PaintingPose | null }[] = [];
		if (view === undefined) {
			sharedLooks.push({ suffix: '', when: [[]], pose: null });
		} else {
			const { variable, states, values } = view;
			for (const value of values) {
				const when = game.requirements(variableIs(variable, value));
				// oxlint-disable-next-line no-await-in-loop -- poses are cached per model and value
				const settled = await this.#poseAt(states, value);
				const pose = settled?.pose ?? null;
				let painting: PaintingPose | null | undefined;
				if (view.painting) {
					const requirement = when.length === 1 && when[0].length === 1 ? when[0][0] : null;
					const choice = requirement ? Math.log2(requirement.mask >>> 0) : NaN;
					painting = value === RESTORED_PAINTING_STATE && pose && !pose.hidden &&
						settled?.states.includes('Enable') && requirement && Number.isInteger(choice)
						? { control: requirement.control, value: choice } : null;
				}
				sharedLooks.push({ suffix: `@state=${value}`, when, pose, painting });
			}
			sharedLooks.push({
				suffix: '@saved',
				...(view.painting && { painting: null }),
				when: game.requirements({
					kind: 'any',
					reverse: true,
					conditions: values.map((value) => variableIs(variable, value)),
				}),
				pose: null,
			});
		}
		for (const [index, model] of models.entries()) {
			const looks = pipe === undefined ? sharedLooks : waterPipeLooks(game, pipe, model.rotation);
			for (const look of looks) {
				const { suffix, when, pose } = look;
				const painting = 'painting' in look ? look.painting : undefined;
				const key = `${effect ? 'effect:' : ''}${ref.grid}/${ref.index + index}${suffix}`;
				this.#models
					.getOrInsertComputed(key, () => ({
						model,
						levelTag: tag,
						source: key,
						owner: owned,
						visibility: { alternatives: [] },
						pose,
						...(painting !== undefined && { painting }),
						grid: ref.grid,
						...('lodGrids' in model && { lodGrids: model.lodGrids }),
					}))
					.visibility.alternatives.push(...allOf(alternatives, when));
			}
		}
	}

	/** @returns the pose `states` settle in with `state` at `value`, or `null` if they don't settle */
	#poseAt(states: ViewStates, value: number): Promise<Awaited<ReturnType<typeof settledPose>> | null> {
		return this.#settled.getOrInsertComputed(`${states.model}:${value}`, () =>
			settledPose(this.#context, states, `state=${value}`, new Map([['state', value]])).catch(
				(error: unknown) => {
					if (!(error instanceof FormatError)) {
						throw error;
					}
					this.result.counts.viewStatesUnsettled++;
					return null;
				},
			),
		);
	}

	/** notes the ECS groups a row slice references, loading under `alternatives` */
	#noteEcsGroups(rows: readonly DynamicEcs[], grid: number, alternatives: Alternatives): void {
		for (const ecs of rows) {
			const key = `${ecs.sceneIndex.toString().padStart(2, '0')}_${ecs.chunk.toString().padStart(8, '0')}`;
			const group = this.ecsGroups
				.getOrInsertComputed(key, () => new Map())
				.getOrInsertComputed(ecs.index, () => ({ visibility: { alternatives: [] }, grid }));
			group.visibility.alternatives.push(...alternatives);
			// the coarsest grid loads the group from farthest
			if (grid >>> 16 > group.grid >>> 16) {
				group.grid = grid;
			}
		}
	}

	/**
	 * @param decoded the ECS groups' entities and lights
	 * @returns the structures, with script and logic switches named after what they show
	 */
	finish(decoded: Awaited<ReturnType<DynamicFiles['readEcsGroups']>>): DynamicStructures {
		const { result } = this;
		nameSwitches(this.#controls.values(), decoded.entities.values());
		result.entities = [...decoded.entities.values()];
		result.lights = [...decoded.lights.values()];
		result.models = [...this.#models.values()];
		result.controls = [...this.#controls.values()];
		result.counts.models = result.models.length;
		return result;
	}
}

/**
 * names script and logic switches after the two most frequent renderer names they gate, so manual groups are
 * identified without inventing an event condition; other controls carry their own names
 */
const nameSwitches = (controls: Iterable<DraftControl>, entities: Iterable<DynamicEntity>): void => {
	const labels = new Map<string, Map<string, number>>();
	for (const { entity, visibility } of entities) {
		const name = entity.name.replace(/#.*$/, '').replace(/ \(\d+\)(?:_ECSMerged)?$/, '');
		for (const control of new Set(
			visibility.alternatives.flatMap((requirements) =>
				requirements.map((requirement) => requirement.control),
			),
		)) {
			const frequencies = labels.getOrInsertComputed(control, () => new Map());
			frequencies.set(name, (frequencies.get(name) ?? 0) + 1);
		}
	}
	for (const control of controls) {
		if (control.kind !== 'script' && control.kind !== 'logic') {
			continue;
		}
		// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
		const ranked = [...(labels.get(control.id) ?? [])].sort((a, b) => b[1] - a[1]);
		control.name =
			ranked
				.slice(0, 2)
				.map(([name]) => name)
				.join(' / ') || control.id;
	}
};

// #endregion
