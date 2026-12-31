import { multiplyMatrices, trsMatrix, unityEulerQuaternion } from '@endfield/formats/unity/transform';
import type { Context } from '@endfield/install/context';
import { compareStrings } from '@endfield/install/util/compare';
import { VfsGroup } from '@endfield/install/vfs';
import type { PlaceInfo } from '@endfield/noclip-format/manifest';
import type { ControlDriver } from '@endfield/noclip-format/states';
import type { Vec3 } from '@endfield/noclip-format/values';

import { mapDefined } from '@mary-ext/array-fns';

import { cabinDoors, type CabinRoom, loadCabins } from '../../game/dynamic/cabins.ts';
import {
	type DecorationAnimatorStart,
	decorationAnimatorStarts,
} from '../../game/dynamic/decoration-animators.ts';
import type { DynamicStructures, StructureModel } from '@endfield/game-data/game/dynamic/dynamic-structures';
import {
	fireSeedActionTarget,
	fireSeedControl,
	loadFireSeedRadii,
	scriptFireSeedLevels,
} from '../../game/fire-seed.ts';
import {
	type InteractiveStandIn,
	loadInteractiveFacilities,
} from '@endfield/game-data/game/interactives/interactive-facilities';
import { nexusVisibility } from '@endfield/game-data/game/interactives/interactive-row';
import {
	activationCondition,
	entityVisibilityTargets,
	loadLevelScripts,
	loadScriptDrivers,
} from '@endfield/game-data/game/script-drivers';
import { interactiveStateGates } from '@endfield/game-data/game/state/interactive-variables';
import { derivedSource, type DraftControl, scriptControlTarget } from '@endfield/game-data/game/state/scene-control';
import {
	scriptWaterLevels,
	type ScriptWaterLevel,
	waterActionTarget,
} from '@endfield/game-data/game/water/water-volume-scripts';
import type { PackCache } from '../cache/pack-cache.ts';
import { memoizeBundleValue, memoizeValue } from '../runner.ts';

import type { PackContent } from './pack-content.ts';

const SCRIPT_DRIVERS_ENTRY = new URL(import.meta.resolve('@endfield/game-data/game/script-drivers'));
const INTERACTIVE_FACILITIES_ENTRY = new URL(import.meta.resolve('@endfield/game-data/game/interactives/interactive-facilities'));

// what level scripts, interactive facilities and Dijiang's cabins add to the scene: their controls, wired to
// what drives them, the prefabs they place, and stand-ins for the facilities whose model isn't found
// (apps/noclip/docs/packing/scene-controls.md)

/** the scene's interactives, as the rest of the pack needs them */
export interface SceneInteractives {
	/** the prefabs facilities place */
	facilityModels: StructureModel[];
	/** the prefabs Dijiang's built cabins place */
	cabinModels: StructureModel[];
	/** facilities placed without a model the reader found, which stand-in cubes mark */
	standIns: InteractiveStandIn[];
	/** by script-controlled group id, the Animator values its level script sets as it starts */
	decorationAnimators: Map<string, DecorationAnimatorStart>;
	/** Dijiang's cabin slots, with the control that builds each */
	cabinRooms: CabinRoom[];
	/** the constant water fills the scene's level scripts set, and how many they compute */
	scriptWater: { levels: ScriptWaterLevel[]; computed: number };
	/** by {@link waterActionTarget}, what runs each script action setting a water fill */
	waterDrivers: ReadonlyMap<string, ControlDriver[]>;
	/** every placed interactive's template and position, by logic id */
	placements: ReadonlyMap<string, { template: string; position: Vec3 }>;
	/** resolved named places across the scene's levels */
	places: PlaceInfo[];
	/**
	 * the player's fire seed, whose control is registered: its control's id and the reveal radii per level;
	 * `null` when no level script of the scene sets it
	 */
	fireSeed: { control: string; radii: [inner: number, outer: number][] } | null;
	/** interactive LevelData files skipped as a whole, and templates or models that couldn't be resolved */
	unsupported: { path: string; reason: string }[];
}

/**
 * loads the scene's level scripts, facilities and cabins, registers their controls and places the facility
 * stand-ins
 *
 * @param context install readers
 * @param content the pack's content, after the dynamic structures' controls; controls, rows and counts are
 *   added
 * @param dynamic the scene's dynamic structures
 * @returns what the rest of the pack needs of them
 */
export const collectInteractives = async (
	context: Context,
	content: PackContent,
	dynamic: Pick<DynamicStructures, 'controls' | 'erosionCores' | 'slots'>,
	cache: PackCache | null = null,
): Promise<SceneInteractives> => {
	const { scene, controls } = content;
	/** script-controlled entities' controls by global id */
	const scripted = new Map(
		mapDefined(dynamic.controls, (control): [string, DraftControl] | undefined =>
			control.kind === 'script' ? [scriptControlTarget(control), control] : undefined,
		),
	);
	let jsonHash = '';
	let tableHash = '';
	if (cache !== null) {
		[jsonHash, tableHash] = await Promise.all([
			context.vfs.group(VfsGroup.JsonData).then((g) => g.catalogHash),
			context.vfs.group(VfsGroup.Table).then((g) => g.catalogHash),
		]);
	}
	const levelScripts = await memoizeValue(cache, {
		entry: SCRIPT_DRIVERS_ENTRY,
		parts: {
			kind: 'levelScripts',
			scene: scene.id,
			// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
			entities: [...scripted.keys()].sort(),
			jsonHash,
		},
		compute: () => loadLevelScripts(context, scene.id, new Set(scripted.keys())),
	});
	const scriptWater = scriptWaterLevels(levelScripts);
	content.count('waterScriptActionsComputed', scriptWater.computed);
	const fireSeedLevels = scriptFireSeedLevels(levelScripts);
	content.count('fireSeedScriptActions', fireSeedLevels.length);
	const decorationAnimators = decorationAnimatorStarts(levelScripts);
	content.count('decorationAnimatorGroups', decorationAnimators.starts.size);
	content.count('decorationAnimatorGroupsUntraced', decorationAnimators.untraced);

	const scriptedInteractives = entityVisibilityTargets(levelScripts.scripts, levelScripts.ownLevels);
	const interactiveStates =
		scene.variables === null
			? new Map()
			: await interactiveStateGates(context.world, scene.variables, scene.game);
	const facilities = await memoizeBundleValue(cache, {
		entry: INTERACTIVE_FACILITIES_ENTRY,
		parts: {
			kind: 'interactiveFacilities',
			scene: scene.id,
			level: scene.level,
			// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
			scripted: [...scriptedInteractives].sort(),
			// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
			erosionCores: [...dynamic.erosionCores.entries()].sort(([a], [b]) => compareStrings(a, b)),
			// oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy
			interactiveStates: [...interactiveStates.entries()].sort(([a], [b]) => compareStrings(a, b)),
			jsonHash,
			tableHash,
		},
		resolver: () => context.resolver(),
		shouldStore: (result) =>
			result.models.every(
				(model) => model.pose === null || model.pose.clips.every((clip) => clip.motion === null),
			),
		compute: () =>
			loadInteractiveFacilities(context, {
				scene: scene.id,
				level: scene.level,
				partition: scene.partition,
				scripted: scriptedInteractives,
				erosionCores: dynamic.erosionCores,
				interactiveStates,
			}),
	});
	content.count('interactiveFacilities', facilities.progressions.length);
	for (const [id, control] of facilities.scriptControls) {
		if (!scripted.has(id)) {
			scripted.set(id, control);
			controls.add(control);
		}
	}
	content.count('scriptInteractives', facilities.scriptControls.size);

	/** by {@link waterActionTarget}, the drivers of the script action setting a water fill */
	const waterDrivers = new Map<string, ControlDriver[]>();
	/** by {@link fireSeedActionTarget}, the drivers of the script action setting the fire seed's level */
	const fireSeedDrivers = new Map<string, ControlDriver[]>();
	{
		const waterActions = scriptWater.levels.map((level) => ({
			script: level.script,
			node: level.node,
			target: waterActionTarget(level),
		}));
		const waterTargets = new Set(waterActions.map(({ target }) => target));
		const fireSeedActions = fireSeedLevels.map((level) => ({
			script: level.script,
			node: level.node,
			target: fireSeedActionTarget(level),
		}));
		const fireSeedTargets = new Set(fireSeedActions.map(({ target }) => target));
		const found = await loadScriptDrivers(context, levelScripts, new Set(scripted.keys()), [
			...waterActions,
			...fireSeedActions,
		]);
		for (const [id, drivers] of found.drivers) {
			const control = scripted.get(id);
			if (control !== undefined) {
				control.drivers = drivers;
			} else if (waterTargets.has(id)) {
				waterDrivers.set(id, drivers);
			} else if (fireSeedTargets.has(id)) {
				fireSeedDrivers.set(id, drivers);
			}
		}
		// a group its scripts set by quest checks whenever they run follows those quests; its default is then the
		// one a finished story gives (see ControlRegistry.finish)
		content.count('scriptGroupsDerived', 0);
		for (const [id, rule] of found.rules) {
			const control = scripted.get(id);
			const condition = control && activationCondition(rule, control.default === 1);
			if (!control || !condition) {
				continue;
			}
			control.assumption = 'set by its level scripts’ quest checks when they run';
			control.source = derivedSource(
				controls.condition({ alternatives: scene.game.requirements(condition) }),
				scene.game.describe(condition),
			);
			content.count('scriptGroupsDerived');
		}
		// a group one script sets only as the player crosses its trigger volumes follows the camera's path through
		// them; its stored flag holds until the camera first crosses one
		content.count('scriptGroupsByVolume', 0);
		for (const [id, rule] of found.volumes) {
			const control = scripted.get(id);
			if (control === undefined) {
				continue;
			}
			control.assumption = `follows the camera through level script ${rule.script}’s trigger volumes, as the game follows the player`;
			control.source = { kind: 'camera', test: { kind: 'triggers', triggers: rule.triggers } };
			content.count('scriptGroupsByVolume');
		}
		content.count('levelScripts', found.counts.scripts);
		content.count('levelScriptsUndecoded', found.counts.undecoded);
		content.count('scriptGroupsWithDrivers', found.counts.targeted);
		content.count('scriptVisibilityUntraced', found.untraced);
		// event types the driver mapping doesn't classify, which drivers name as `unknown`
		content.count('scriptEventTypesUnmapped', found.unmapped.size);
		if (found.unmapped.size > 0) {
			content.log(
				`script events without a driver mapping: ${found.unmapped
					.entries()
					.map(([type, paths]) => `${type} ×${paths}`)
					.toArray()
					.join(', ')}`,
			);
		}
	}

	content.diagnostics.merge(facilities.gaps);
	for (const standIn of facilities.standIns) {
		// a metre cube on the interactive's pivot, since its model's size isn't known
		content.addStandInCube(
			{
				matrix: onPivot(trsMatrix(standIn.position, unityEulerQuaternion(standIn.rotation), standIn.scale)),
				tag: standIn.levelTag,
				visibility: standIn.visibility,
				loadReach: null,
			},
			{ path: standIn.source, name: standIn.template, reason: standIn.reason },
		);
	}

	const cabins = await loadCabins(context, dynamic.slots, scene.partition);
	content.count('cabinSlots', cabins.rooms.length);
	{
		// a Dijiang cabin's door opens once the cabin is built
		const linked = cabinDoors(
			dynamic.slots,
			facilities.doors.map(({ control, position }) => ({ id: control.id, position })),
		);
		for (const { control } of facilities.doors) {
			const cabin = linked.get(control.id);
			if (cabin !== undefined) {
				control.assumption = 'follows its Dijiang cabin slot';
				control.source = derivedSource(
					controls.condition({ alternatives: [[{ control: cabin, mask: 2 }]] }),
					['open while ', { control: cabin, text: 'its cabin slot' }, ' is built'],
				);
			}
		}
		content.count('doors', facilities.doors.length);
		content.count('cabinDoors', linked.size);
	}
	controls.add(
		...facilities.progressions,
		...facilities.created,
		...facilities.activities,
		...cabins.controls,
		...facilities.doors.map(({ control }) => control),
		...facilities.bridges,
		...facilities.proximityControls,
	);
	content.count('bridges', facilities.bridges.length);
	content.count('unsupportedInteractiveFiles', facilities.unsupported.length);

	let fireSeed: SceneInteractives['fireSeed'] = null;
	if (fireSeedLevels.length > 0) {
		const radii = await loadFireSeedRadii(context);
		const control = fireSeedControl(radii, fireSeedLevels, fireSeedDrivers);
		controls.add(control);
		// it reveals effects rather than gating content, in the levels whose scripts set it
		const scriptLevels = new Set(
			mapDefined(fireSeedLevels, ({ script }) => levelScripts.scripts.find(({ id }) => id === script)?.level),
		);
		controls.keep(
			control.id,
			mapDefined(scene.partition?.levels ?? [], ({ id, tag }) => (scriptLevels.has(id) ? tag : undefined)),
		);
		fireSeed = { control: control.id, radii };
	}
	// Resolve story controls outside the memoized loader, including on cache hits.
	let facilityModels = facilities.models;
	if (scene.id === 'base01_lv001') {
		facilityModels = facilityModels.map((model) => {
			if (model.logicId !== '9800000003' ||
				facilities.placements.get(model.logicId)?.template !== 'int_spacestation_center_controller') {
				return model;
			}
			return { ...model, visibility: nexusVisibility(scene.game, model.visibility) };
		});
	}
	return {
		facilityModels,
		cabinModels: cabins.models,
		standIns: facilities.standIns,
		decorationAnimators: decorationAnimators.starts,
		cabinRooms: cabins.rooms,
		scriptWater,
		waterDrivers,
		placements: facilities.placements,
		places: facilities.places,
		fireSeed,
		unsupported: facilities.unsupported,
	};
};

/**
 * @param matrix a placement's transform
 * @returns a metre cube's transform standing on the placement's pivot, scaled with it
 */
export const onPivot = (matrix: Float32Array): Float32Array =>
	multiplyMatrices(matrix, trsMatrix([0, 0.5, 0], [0, 0, 0, 1], [1, 1, 1]));
