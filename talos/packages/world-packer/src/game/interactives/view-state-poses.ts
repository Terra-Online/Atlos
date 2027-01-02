import { FormatError } from '@atlos/endfield-formats/binary/binary-reader';
import { isMemoryPackObject, type MemoryPackValue } from '@atlos/endfield-formats/endfield/memory-pack';
import { type ClipMotion, readClipEndPose, readClipMotion } from '@atlos/endfield-formats/unity/animation-clip';
import { UnityClass } from '@atlos/endfield-formats/unity/serialized-file';
import type { TypeTreeObject } from '@atlos/endfield-formats/unity/type-tree';
import { booleanField, objectField } from '@atlos/endfield-formats/unity/values';
import type { Context } from '@atlos/endfield-install/context';
import { compareNumbers } from '@atlos/endfield-install/util/compare';
import { VfsGroup } from '@atlos/endfield-install/vfs';

import { type EmissiveColors, readEmissiveConfig, ROOT_EMISSIVE } from '../prefabs/emissive-override.ts';
import type { PoseClip, PrefabPose } from '../prefabs/prefab.ts';

// model view states (`ModelViewStateControllerData`) and the poses they settle in.
// rules: docs/game-data/interactives.md#interactive-view-states.

const ROOT = 'Beyond_Gameplay_Core_ModelViewStateController_MVSCModelViewStateControllerDataForMemoryPack';

/** a decoded MemoryPack record */
export type ViewStateRecord = { [key: string]: MemoryPackValue };

/** a model's decoded view-state controller */
export interface ViewStates {
	model: string;
	/** where it was read from, for errors */
	path: string;
	data: ViewStateRecord;
}

/**
 * a ModelTable model and the model whose view states it uses: its own id, or the one its row names in
 * `dependModelViewDataId` (a resized copy borrows its original's)
 */
export interface ModelViews {
	model: string;
	source: string;
}

/** the values a model's state machines test, by key; keys left out are false or 0 */
export type Blackboard = ReadonlyMap<string, boolean | number>;

/**
 * @param value a decoded list
 * @returns its records
 */
export const records = (value: MemoryPackValue | undefined): ViewStateRecord[] =>
	Array.isArray(value) ? value.filter(isMemoryPackObject) : [];

/**
 * @param value a decoded value
 * @returns it as a string, or `null`
 */
export const text = (value: MemoryPackValue | undefined): string | null =>
	typeof value === 'string' ? value : null;

/**
 * @param context install readers
 * @param model the ModelTable id, and `source`, the id whose view-state file it uses ({@link ModelViews})
 * @returns the model's view states, or `null` when it has none
 * @throws {FormatError} if the file isn't a view-state controller
 */
export const readViewStates = async (
	context: Pick<Context, 'vfs' | 'memoryPack'>,
	{ model, source }: ModelViews,
): Promise<ViewStates | null> => {
	const path = `Data/Json/Interactive/ModelViewStateControllerData/${source}.json`;
	const bytes = await context.vfs.tryRead(VfsGroup.JsonData, path);
	if (bytes === undefined) {
		return null;
	}
	const data = (await context.memoryPack()).decode(bytes, ROOT);
	if (!isMemoryPackObject(data)) {
		throw new FormatError(`${path} isn't a view state controller`);
	}
	return { model, path, data };
};

/** the game's `Comparison`: 0 =, 1 >, 2 <, 3 ≥, 4 ≤ */
const compare = (value: number, comparison: number, target: number): boolean => {
	switch (comparison) {
		case 0: {
			return value === target;
		}
		case 1: {
			return value > target;
		}
		case 2: {
			return value < target;
		}
		case 3: {
			return value >= target;
		}
		case 4: {
			return value <= target;
		}
		default: {
			throw new FormatError(`unknown view state comparison ${comparison}`);
		}
	}
};

/**
 * @returns whether a transition condition holds; a trigger never has fired
 * @throws {FormatError} for an unknown comparison or value type
 */
const holds = (condition: ViewStateRecord, blackboard: Blackboard): boolean => {
	const key = text(condition.key) ?? '';
	const wrapper = isMemoryPackObject(condition.conditionValue) ? condition.conditionValue : {};
	const union = isMemoryPackObject(wrapper.conditionValue) ? wrapper.conditionValue : {};
	const comparison = typeof condition.comparison === 'number' ? condition.comparison : 0;
	const value = blackboard.get(key);
	let result: boolean;
	// `DataType`: 0 bool, 1 float, 2 int, 3 trigger
	switch (wrapper.type) {
		case 0: {
			result = compare(
				value === true || (typeof value === 'number' && value !== 0) ? 1 : 0,
				comparison,
				union.boolValue === true ? 1 : 0,
			);
			break;
		}
		case 1: {
			result = compare(typeof value === 'number' ? value : 0, comparison, Number(union.floatValue ?? 0));
			break;
		}
		case 2: {
			result = compare(typeof value === 'number' ? value : 0, comparison, Number(union.intValue ?? 0));
			break;
		}
		case 3: {
			result = false;
			break;
		}
		default: {
			throw new FormatError(`unknown view state condition type ${JSON.stringify(wrapper.type)}`);
		}
	}
	return condition.isInvert === true ? !result : result;
};

/**
 * @param layer an animator layer's state machine
 * @param blackboard the values its conditions test
 * @returns the states the layer enters, from its starting state to the one it rests in: the first transition
 *   whose conditions all hold is taken (one without conditions always is) until none holds
 * @throws {FormatError} if the layer has no starting state or its transitions loop
 */
export const settledPath = (layer: ViewStateRecord, blackboard: Blackboard): ViewStateRecord[] => {
	const layerName = text(layer.layerName) ?? '?';
	const states = new Map(records(layer.stateDatas).map((state) => [text(state.stateName) ?? '', state]));
	const start = records(layer.stateDatas).find((candidate) => candidate.isStartingNode === true);
	if (start === undefined) {
		throw new FormatError(`view state layer ${layerName} has no starting state`);
	}
	const path: ViewStateRecord[] = [];
	let state: ViewStateRecord = start;
	for (;;) {
		if (path.includes(state)) {
			throw new FormatError(`view state layer ${layerName} loops at ${text(state.stateName) ?? '?'}`);
		}
		path.push(state);
		const next: ViewStateRecord | undefined = records(state.transitions).find((transition) =>
			records(
				isMemoryPackObject(transition.conditionGroup) ? transition.conditionGroup.conditions : [],
			).every((condition) => holds(condition, blackboard)),
		);
		const target: ViewStateRecord | undefined =
			next === undefined ? undefined : states.get(text(next.targetStateName) ?? '');
		if (target === undefined) {
			return path;
		}
		state = target;
	}
};

/**
 * @param states a model's view states
 * @param key an int key their transitions test
 * @returns the values any transition condition compares the key against, ascending and deduplicated
 */
export const testedValues = (states: ViewStates, key: string): number[] => {
	const values = new Set<number>();
	for (const animator of records(states.data.modelAnimatorDatas)) {
		for (const layer of records(animator.layerFsmDatas)) {
			for (const state of records(layer.stateDatas)) {
				for (const transition of records(state.transitions)) {
					const group = isMemoryPackObject(transition.conditionGroup)
						? transition.conditionGroup.conditions
						: [];
					for (const condition of records(group)) {
						const wrapper = isMemoryPackObject(condition.conditionValue) ? condition.conditionValue : {};
						const union = isMemoryPackObject(wrapper.conditionValue) ? wrapper.conditionValue : {};
						if (text(condition.key) === key && wrapper.type === 2 && typeof union.intValue === 'number') {
							values.add(union.intValue);
						}
					}
				}
			}
		}
	}
	const sorted = [...values];
	sorted.sort(compareNumbers);
	return sorted;
};

/**
 * @param states a model's view states
 * @returns whether any state of any layer has a `SetActive` behaviour, so it can switch a GameObject
 */
export const switchesGameObjects = (states: ViewStates): boolean =>
	records(states.data.modelAnimatorDatas).some((animator) =>
		records(animator.layerFsmDatas).some((layer) =>
			records(layer.stateDatas).some((state) =>
				records(state.behaviors).some((behavior) =>
					text(behavior.$type)?.endsWith('SetActiveBehaviorDataForMemoryPack'),
				),
			),
		),
	);

/** an effect a model's view states keep playing once they rest */
export interface RestingEffect {
	/** the effect's name, which names its prefab */
	effect: string;
	/** the GameObject it plays on, by name */
	node: string | null;
	/** where it plays when the model has no {@link node}: the animator's GameObject, `null` for the prefab root */
	fallback: string | null;
	/** whether it turns with its GameObject; one that doesn't keeps the world's axes */
	followRotation: boolean;
}

/**
 * the effects a layer's effect behaviours leave playing once it rests: the persistent ones its states
 * switched on and not off again, in the order it enters them, and the resting state's others. fire-and-forget
 * effects are left to run out
 *
 * @param animator the GameObject the layer's animator drives, `null` for the prefab root
 * @param path the states the layer enters ({@link settledPath})
 * @returns the effects, one per effect and GameObject
 */
export const restingEffects = (
	animator: string | null,
	path: readonly ViewStateRecord[],
): RestingEffect[] => {
	const playing = new Map<string, RestingEffect>();
	for (const [i, state] of path.entries()) {
		const resting = i === path.length - 1;
		for (const behavior of records(state.behaviors)) {
			const effect = text(behavior.effectId);
			if (!text(behavior.$type)?.endsWith('_MVSCEffectBehaviorDataForMemoryPack') || !effect) {
				continue;
			}
			if (behavior.fireAndForget === true) {
				continue;
			}
			const node = text(behavior.effectNodeName) || null;
			const key = `${effect}@${node ?? ''}`;
			const persistent = behavior.isPersistence === true;
			if ((persistent && behavior.active !== true) || (!persistent && !resting)) {
				if (persistent) {
					playing.delete(key);
				}
				continue;
			}
			playing.set(key, {
				effect,
				node,
				fallback: animator,
				// a detached effect is placed once at its GameObject's pose
				followRotation: behavior.followRot === true || behavior.dontFollowTrans === true,
			});
		}
	}
	return [...playing.values()];
};

/**
 * the lengths a layer's length behaviours leave set on their GameObjects' `VFXAdjustLength`, in the order the
 * layer enters its states: a length stays once its state is left. one whose float isn't on the blackboard
 * sets nothing
 *
 * @param path the states the layer enters ({@link settledPath})
 * @param blackboard the values its conditions test
 * @returns the lengths, by GameObject name
 */
export const restingLengths = (
	path: readonly ViewStateRecord[],
	blackboard: Blackboard,
): Map<string, number> => {
	const lengths = new Map<string, number>();
	for (const state of path) {
		for (const behavior of records(state.behaviors)) {
			const node = text(behavior.nodeName);
			if (!text(behavior.$type)?.endsWith('_MVSCEffectLengthBehaviorDataForMemoryPack') || !node) {
				continue;
			}
			const value =
				behavior.dependBlackBoard === true
					? blackboard.get(text(behavior.dependFloatKey) ?? '')
					: Number(behavior.val ?? 0);
			if (typeof value === 'number') {
				lengths.set(node, value + Number(behavior.deviation ?? 0));
			}
		}
	}
	return lengths;
};

/**
 * the emissive configs a layer's emissive behaviours leave on their GameObjects'
 * `AnimationProperties_Emissive`, in the order the layer enters its states: a config stays once its state is
 * left, and a blend ends on its config. an empty name means the animator's own GameObject
 *
 * @param animator the GameObject the layer's animator drives, `null` for the prefab root
 * @param path the states the layer enters ({@link settledPath})
 * @returns each config's path hash, by GameObject name ({@link ROOT_EMISSIVE} for the root)
 */
export const restingEmissives = (
	animator: string | null,
	path: readonly ViewStateRecord[],
): Map<string, bigint> => {
	const configs = new Map<string, bigint>();
	for (const state of path) {
		for (const behavior of records(state.behaviors)) {
			const hash = behavior.emissiveConfigHash;
			if (!text(behavior.$type)?.endsWith('_MVSCEmissiveBehaviorDataForMemoryPack')) {
				continue;
			}
			const node = text(behavior.emissiveNodeName) || (animator ?? ROOT_EMISSIVE);
			if (typeof hash === 'string' || typeof hash === 'number') {
				configs.set(node, BigInt.asUintN(64, BigInt(hash)));
			}
		}
	}
	return configs;
};

/**
 * a settled state's looping clip keeps playing; any other rests on its end pose
 *
 * @param clip an AnimationClip
 * @returns its motion when it loops, `null` otherwise or when its curves can't be read (it then holds its end
 *   pose)
 */
export const loopingMotion = (clip: TypeTreeObject): ClipMotion | null => {
	if (!booleanField(objectField(clip, 'm_MuscleClip'), 'm_LoopTime')) {
		return null;
	}
	try {
		return readClipMotion(clip);
	} catch (error) {
		if (error instanceof FormatError) {
			return null;
		}
		throw error;
	}
};

/**
 * the GameObjects settled states' `SetActive` behaviours switch. an empty name switches the animator's own
 * GameObject, so on the prefab root's animator it switches the whole prefab
 *
 * @param settled each animator's states, in layer order ({@link statesPose})
 * @returns the switched GameObjects by name, later states winning, and whether the prefab root stays on
 */
export const stateSwitches = (
	settled: readonly { animator: string | null; states: readonly ViewStateRecord[] }[],
): { active: Map<string, boolean>; rootActive: boolean } => {
	const active = new Map<string, boolean>();
	let rootActive = true;
	for (const { animator, states: layerStates } of settled) {
		for (const state of layerStates) {
			for (const behavior of records(state.behaviors)) {
				const target = text(behavior.gameObjName);
				if (!text(behavior.$type)?.endsWith('SetActiveBehaviorDataForMemoryPack') || target === null) {
					continue;
				}
				if (target !== '') {
					active.set(target, behavior.active === true);
				} else if (animator !== null) {
					active.set(animator, behavior.active === true);
				} else {
					rootActive = behavior.active === true;
				}
			}
		}
	}
	return { active, rootActive };
};

/**
 * @param context bundle and path readers
 * @param states the model's view states
 * @param key tells this pose apart from the model's others, for caching
 * @param settled each animator's states to draw: the GameObject its clips bind below (`null` for the prefab
 *   root) and one state per layer, in layer order
 * @returns the states' clip end poses and the GameObjects their SetActive behaviours switch, `hidden` when
 *   they switch the prefab root off
 * @throws {FormatError} if a clip isn't listed, found or readable
 */
export const statesPose = async (
	context: Pick<Context, 'world' | 'resolver'>,
	states: ViewStates,
	key: string,
	settled: readonly { animator: string | null; states: readonly ViewStateRecord[] }[],
): Promise<PrefabPose> => {
	const clipHashes = new Map(
		records(states.data.clipAssetInfos).map((info) => [text(info.animationClipName), info.animationClipHash]),
	);
	const [resolver, pathOf] = await Promise.all([context.resolver(), context.world.pathLookup()]);
	const clips: PoseClip[] = [];
	const { active, rootActive } = stateSwitches(settled);
	for (const { animator, states: layerStates } of settled) {
		for (const state of layerStates) {
			if (state.isHaveClip !== true) {
				continue;
			}
			const clipName = text(state.animationClipName);
			const hashValue = clipHashes.get(clipName);
			if (typeof hashValue !== 'string' && typeof hashValue !== 'number') {
				throw new FormatError(`${states.path} lists no clip ${clipName}`);
			}
			const hash = BigInt.asUintN(64, BigInt(hashValue));
			const clipPath = pathOf(hash);
			if (clipPath === undefined) {
				throw new FormatError(`${states.path}: clip ${clipName} isn't in StringPathHash`);
			}
			// oxlint-disable-next-line no-await-in-loop -- a few one-frame clips per model
			const clip = await resolver.findUnique({ hash, path: clipPath }, UnityClass.AnimationClip);
			// oxlint-disable-next-line no-await-in-loop -- as above
			const data = await resolver.read(clip);
			clips.push({ animator, ...readClipEndPose(data), motion: loopingMotion(data) });
		}
	}
	const pose: PrefabPose = { key: `${states.model}:${key}`, clips, active };
	return rootActive ? pose : { ...pose, hidden: true };
};

/**
 * @param context bundle and path readers
 * @param states the model's view states, for errors
 * @param hashes emissive configs' path hashes, by GameObject name ({@link restingEmissives})
 * @returns the configs, by GameObject name
 * @throws {FormatError} if a config isn't in StringPathHash or can't be read
 */
const emissiveConfigs = async (
	context: Pick<Context, 'world' | 'resolver'>,
	states: ViewStates,
	hashes: ReadonlyMap<string, bigint>,
): Promise<Map<string, EmissiveColors>> => {
	const [resolver, pathOf] = await Promise.all([context.resolver(), context.world.pathLookup()]);
	const configs = new Map<string, EmissiveColors>();
	for (const [node, hash] of hashes) {
		const path = pathOf(hash);
		if (path === undefined) {
			throw new FormatError(`${states.path}: emissive config ${hash} isn't in StringPathHash`);
		}
		// oxlint-disable-next-line no-await-in-loop -- one or two configs per model
		const ref = await resolver.findUnique({ hash, path }, UnityClass.MonoBehaviour);
		// oxlint-disable-next-line no-await-in-loop -- as above
		configs.set(node, await readEmissiveConfig(resolver, ref));
	}
	return configs;
};

/**
 * @param context bundle and path readers
 * @param states the model's view states
 * @param key tells this pose apart from the model's others, for caching
 * @param blackboard the values the state machines test
 * @returns the pose every animator layer settles in under those values, with the lengths they leave set, the
 *   settled states' names and the effects they leave playing
 * @throws {FormatError} if a layer can't settle or a clip can't be read
 */
export const settledPose = async (
	context: Pick<Context, 'world' | 'resolver'>,
	states: ViewStates,
	key: string,
	blackboard: Blackboard,
): Promise<{ pose: PrefabPose; states: string[]; effects: RestingEffect[] }> => {
	const effects: RestingEffect[] = [];
	const lengths = new Map<string, number>();
	const emissiveHashes = new Map<string, bigint>();
	const settled = records(states.data.modelAnimatorDatas).map((animator) => {
		const name = text(animator.modelName);
		const driven = name === '$$ROOT$$' ? null : name;
		const paths = records(animator.layerFsmDatas).map((layer) => settledPath(layer, blackboard));
		effects.push(...paths.flatMap((path) => restingEffects(driven, path)));
		for (const path of paths) {
			for (const [node, length] of restingLengths(path, blackboard)) {
				lengths.set(node, length);
			}
			for (const [node, hash] of restingEmissives(driven, path)) {
				emissiveHashes.set(node, hash);
			}
		}
		return { animator: driven, states: paths.map((path) => path[path.length - 1]) };
	});
	let pose = await statesPose(context, states, key, settled);
	if (pose.hidden === true) {
		// effects playing under a switched-off root don't show
		effects.length = 0;
	}
	if (lengths.size > 0) {
		pose = { ...pose, key: `${pose.key} lengths ${JSON.stringify([...lengths])}`, lengths };
	}
	if (emissiveHashes.size > 0) {
		const emissive = await emissiveConfigs(context, states, emissiveHashes);
		const keyed = emissiveHashes
			.entries()
			.map(([node, hash]) => [node, String(hash)])
			.toArray();
		pose = { ...pose, key: `${pose.key} emissive ${JSON.stringify(keyed)}`, emissive };
	}
	return {
		pose,
		states: settled.flatMap(({ states: layerStates }) =>
			layerStates.map((state) => text(state.stateName) ?? ''),
		),
		effects,
	};
};

/**
 * view-state blackboard keys known to be driven by transient runtime/combat/player-motion events rather than
 * initial settled state, excluded from untested-key gap reports
 */
export const KNOWN_RUNTIME_VIEW_STATE_KEYS: ReadonlySet<string> = new Set([
	'isDead',
	'IsMoving',
	'moving',
	'PlayerStepOn',
	'InBattle',
	'IsHit',
]);

/** fields in decoded `ModelViewStateControllerData` condition objects that name a blackboard key */
const CONDITION_KEY_FIELDS = ['key', 'paramName', 'blackboardKey', 'propertyKey', 'conditionKey', 'varName'];

/**
 * collects every blackboard key tested by `states` that is neither supplied by `supplied` nor in
 * {@link KNOWN_RUNTIME_VIEW_STATE_KEYS}
 *
 * @param states a model's decoded view-state controller
 * @param supplied keys the caller supplied (or explicitly knows) when settling `states`
 * @returns sorted list of untested blackboard keys
 */
export const untestedViewStateKeys = (states: ViewStates, supplied: ReadonlySet<string>): string[] => {
	const tested = new Set<string>();
	const visit = (value: MemoryPackValue): void => {
		if (value === null || typeof value !== 'object') {
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) {
				visit(item);
			}
			return;
		}
		for (const field of CONDITION_KEY_FIELDS) {
			const name = value[field];
			if (typeof name === 'string' && name.length > 0) {
				tested.add(name);
			}
		}
		for (const child of Object.values(value)) {
			visit(child);
		}
	};
	visit(states.data);
	const missing: string[] = [];
	for (const key of tested) {
		if (!supplied.has(key) && !KNOWN_RUNTIME_VIEW_STATE_KEYS.has(key)) {
			missing.push(key);
		}
	}
	// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
	return missing.sort();
};
