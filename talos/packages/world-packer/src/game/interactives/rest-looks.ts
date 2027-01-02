import type { LevelInteractive } from '@atlos/endfield-formats/endfield/level-interactives';
import type { MemoryPackValue } from '@atlos/endfield-formats/endfield/memory-pack';
import { unityEulerQuaternion } from '@atlos/endfield-formats/unity/transform';

import { mapDefined, unique } from '@mary-ext/array-fns';

import type { PrefabPose } from '../prefabs/prefab.ts';
import type { InteractiveStateGate } from '../state/interactive-variables.ts';
import { type DraftControl, sceneControl, switchValues } from '../state/scene-control.ts';

import {
	collectPlacementValues,
	collectTemplateDefaults,
	type MatchedBlackboardContributor,
	SPORE_MUSHROOM_COMPONENTS,
	VERTICAL_ROPE_COMPONENTS,
	verticalRopeFloats,
} from './blackboard-contributors.ts';
import type { FacilityContext, FacilitySources, PrefabHashes } from './facility-sources.ts';
import type { InteractiveKind, InteractiveRow, SingleModelTemplate } from './interactive-row.ts';
import { lifterStart, readLifterLook } from './lifters.ts';

export { SPORE_MUSHROOM_COMPONENTS, VERTICAL_ROPE_COMPONENTS, verticalRopeFloats };
import { componentFloat, type EntityProperties, STATE_KEY, stateOf } from './template-data.ts';
import type { TemplateTraits } from './template-traits.ts';
import {
	type ModelViews,
	readViewStates,
	type RestingEffect,
	settledPose,
	switchesGameObjects,
	untestedViewStateKeys,
} from './view-state-poses.ts';

/** the component of campfires */
export const CAMPFIRE_COMPONENTS = ['_InteractiveCampfireComponentDataForMemoryPack'];

/**
 * interactive component types whose `target_list` links a switch to the interactive it toggles: `WaterSwitch`
 * (98), `CommonSwitchComponent` (102), and `SwitchCommonNoElectric` (175)
 */
const SWITCH_TARGET_COMPONENTS = [98, 102, 175];

/**
 * @param row a placed interactive
 * @param targets by target interactive logic id, the control conditions for its off/on state
 * @returns the unique target state gate this switch drives, or `null` when it targets none or several
 */
export const switchTargetGate = (
	row: LevelInteractive,
	targets: ReadonlyMap<string, InteractiveStateGate>,
): InteractiveStateGate | null => {
	const matched = new Map<string, InteractiveStateGate>();
	for (const component of SWITCH_TARGET_COMPONENTS) {
		const list = row.componentProperties.get(component)?.find((param) => param.key === 'target_list');
		if (list === undefined) {
			continue;
		}
		for (const value of list.values) {
			if (value.bits === 0n || value.bits === row.id) {
				continue;
			}
			const id = value.bits.toString();
			const gate = targets.get(id);
			if (gate !== undefined) {
				matched.set(id, gate);
			}
		}
	}
	return matched.size === 1 ? matched.values().next().value! : null;
};

/** a settled look of an interactive's model, its settled states' names and the effects they leave playing */
export interface SettledLook {
	pose: PrefabPose;
	states: string[];
	effects: RestingEffect[];
}

/**
 * an interactive model's looks at rest. `away` and `near` are indexed by the activation (campfires: 0 not
 * activated, 1 activated; every other interactive has only 0). `near` is `null` when nothing the player's
 * presence sets changes the look
 */
export interface InteractiveLooks {
	away: SettledLook[];
	near: SettledLook[] | null;
	/** whether any of the model's view states switches a GameObject on or off */
	switches: boolean;
	/** blackboard keys tested by the model's view states that were not supplied when settling */
	untestedKeys: string[];
}

/** a view-state key that follows the player, and how near the player must be for it to hold */
export interface PlayerKey {
	key: string;
	radius: number;
}

/**
 * view-state keys the player's presence sets, by the template component that sets them: `Distance` within the
 * interest component's distance, and a campfire's `InZone` inside its trigger sphere
 */
const PLAYER_KEYS = [
	{
		key: 'Distance',
		component: '_MainCharacterInterestComponentDataForMemoryPack',
		property: 'main_character_interest_distance',
	},
	{ key: 'InZone', component: '_TriggerObserverComponentDataForMemoryPack', property: 'radius' },
];

/**
 * @param template a decoded interactive template
 * @returns the player-set keys its components drive
 */
export const playerKeys = (template: MemoryPackValue): PlayerKey[] =>
	mapDefined(PLAYER_KEYS, ({ key, component, property }) => {
		const radius = componentFloat(template, component, property);
		return radius === null || !(radius > 0) ? undefined : { key, radius };
	});

/** what a model's view states are settled with */
export interface LookKeys {
	/** whether the model's `Enabled` key is the player's activation */
	campfire: boolean;
	/** the player-set keys the template drives; one whose radius is largest counts */
	keys: readonly PlayerKey[];
	/** the `state` key's value, `null` when nothing sets it */
	state: number | null;
	/** keys the interactive's components set before its view states start */
	values: ReadonlyMap<string, boolean | number>;
}

/**
 * @param context install readers and the bundle resolver
 * @param model a ModelTable model and the model whose view states it uses
 * @param keys what its view states are settled with
 * @returns the model's settled looks, or `null` when it has no view states
 * @throws {FormatError} if a state machine can't settle or a clip can't be read
 */
export const readInteractiveLooks = async (
	context: FacilityContext,
	model: ModelViews,
	{ campfire, keys, state, values }: LookKeys,
): Promise<InteractiveLooks | null> => {
	const states = await readViewStates(context, model);
	if (states === null) {
		return null;
	}
	const activations = campfire ? [false, true] : [null];
	const settle = (activated: boolean | null, near: boolean) => {
		const blackboard = new Map<string, boolean | number>(values);
		if (state !== null) {
			blackboard.set(STATE_KEY, state);
		}
		if (activated !== null) {
			blackboard.set('Enabled', activated);
		}
		for (const { key } of keys) {
			blackboard.set(key, near);
		}
		const key = `${state === null ? '' : `state ${state} `}${activated === null ? '' : activated ? 'activated ' : 'locked '}${near ? 'near' : 'away'}`;
		return settledPose(context, states, key, blackboard);
	};
	const away: SettledLook[] = [];
	const near: SettledLook[] = [];
	for (const activated of activations) {
		// oxlint-disable-next-line no-await-in-loop -- a few one-frame clips per model
		away.push(await settle(activated, false));
		if (keys.length > 0) {
			// oxlint-disable-next-line no-await-in-loop -- as above
			near.push(await settle(activated, true));
		}
	}
	const supplied = new Set<string>(values.keys());
	if (state !== null) {
		supplied.add(STATE_KEY);
	}
	if (campfire) {
		supplied.add('Enabled');
	}
	for (const { key } of keys) {
		supplied.add(key);
	}
	const changes = near.some((look, i) => look.states.join() !== away[i].states.join());
	return {
		away,
		near: changes ? near : null,
		switches: switchesGameObjects(states),
		untestedKeys: untestedViewStateKeys(states, supplied),
	};
};

/** a template's settled looks and what they were settled with */
interface TemplateLooks {
	model: string;
	looks: InteractiveLooks;
	campfire: boolean;
	keys: PlayerKey[];
	/** how near the player must be for the near look, `null` when nothing the player sets changes it */
	radius: number | null;
	/** the `state` `looks` were settled with, `null` when nothing passes one on */
	state: number | null;
	/** view-state keys the template's components always set on start */
	defaults: Map<string, boolean | number>;
	/** matched blackboard contributors supplying per-placement view-state keys */
	blackboard: MatchedBlackboardContributor[];
	/** a lift's decoded template, whose platform and pole follow its floor */
	lifter: MemoryPackValue | null;
	entity: EntityProperties | null;
}

/**
 * interactives with view states, drawn as they rest: campfires locked or activated under an `activation:<row
 * id>` control, and those the player's presence changes away or near under a `proximity:<row id>` control. a
 * placement's own `state`, a vertical rope's length and a lift's floor settle its model again; a lift's
 * platform and pole are also placed at its floor
 */
export class RestLooks implements InteractiveKind {
	/** controls of interactives whose look follows the player's presence, in placement order */
	readonly proximityControls: DraftControl[] = [];
	readonly #sources: FacilitySources;
	readonly #prefabs: PrefabHashes;
	readonly #progressions: DraftControl[];
	readonly #doodads: { has(key: string): boolean };
	readonly #rows: ReadonlyMap<bigint, LevelInteractive>;
	readonly #targetStates: ReadonlyMap<string, InteractiveStateGate>;
	/** by template key */
	readonly #templates = new Map<string, TemplateLooks>();
	/** by model and what it's settled with; `null` without view states or when they can't be read */
	readonly #looks = new Map<string, Promise<InteractiveLooks | null>>();

	/**
	 * @param sources install readers, where unreadable view states are reported
	 * @param options.prefabs the prefab hash lookup, where a lift's prefab is found
	 * @param options.progressions where campfires' activation controls go
	 * @param options.doodads doodad-group shells, which draw no look of their own
	 * @param options.rows placed rows by id, where a vertical rope's port finds its other port
	 * @param options.targetStates by target logic id, off/on conditions for interactives that switches toggle
	 */
	constructor(
		sources: FacilitySources,
		{
			prefabs,
			progressions,
			doodads,
			rows,
			targetStates,
		}: {
			prefabs: PrefabHashes;
			progressions: DraftControl[];
			doodads: { has(key: string): boolean };
			rows: ReadonlyMap<bigint, LevelInteractive>;
			targetStates: ReadonlyMap<string, InteractiveStateGate>;
		},
	) {
		this.#sources = sources;
		this.#prefabs = prefabs;
		this.#progressions = progressions;
		this.#doodads = doodads;
		this.#rows = rows;
		this.#targetStates = targetStates;
	}

	async prepare(key: string, { model }: SingleModelTemplate, traits: TemplateTraits): Promise<void> {
		if (traits.kind !== 'other' || this.#doodads.has(key)) {
			return;
		}
		const { campfire, keys, start, blackboard, lifter, entity } = traits;
		const state = start === null ? null : (start.variants.get(key) ?? start.state);
		const defaults = collectTemplateDefaults(blackboard);
		const looks = await this.#looksOf(model, { campfire, keys, state, values: defaults });
		if (looks !== null) {
			for (const untested of looks.untestedKeys) {
				this.#sources.gaps.push({
					severity: 'gap',
					domain: 'interactive',
					source: key,
					name: model,
					reason: `untested view-state key ${untested}`,
				});
			}
			const radius = looks.near === null ? null : Math.max(...keys.map((entry) => entry.radius));
			this.#templates.set(key, {
				model,
				looks,
				campfire,
				keys,
				radius,
				state,
				defaults,
				blackboard,
				lifter,
				entity,
			});
		}
	}

	async place(placed: InteractiveRow): Promise<boolean> {
		const { row } = placed;
		const rest = this.#templates.get(row.template);
		if (rest === undefined) {
			return false;
		}
		const { campfire, radius } = rest;
		let { looks } = rest;
		// a placement's own `state` overrides its template's
		const state = (rest.state === null ? null : stateOf(row)) ?? rest.state;
		const extra = collectPlacementValues(rest.blackboard, row, this.#rows);
		const lift = rest.lifter && rest.entity && lifterStart(rest.lifter, rest.entity, row);
		if (lift && 'reason' in lift) {
			this.#sources.report(placed.source, `${lift.reason}; drawn as saved`);
		} else if (lift) {
			for (const [key, value] of lift.keys) {
				extra.set(key, value);
			}
		}
		if (state !== rest.state || extra.size > 0) {
			const values = new Map<string, boolean | number>(rest.defaults);
			for (const [key, value] of extra) {
				values.set(key, value);
			}
			looks = (await this.#looksOf(rest.model, { campfire, keys: rest.keys, state, values })) ?? looks;
		}
		const [form] = placed.template.forms;
		// a switch linked via `target_list` to a controlled bridge or door follows its target's off/on state
		if (!campfire && rest.state !== null && extra.size === 0 && !lift) {
			const target = switchTargetGate(row, this.#targetStates);
			if (target !== null) {
				const [offLooks, onLooks] = await Promise.all([
					this.#looksOf(rest.model, { campfire: false, keys: rest.keys, state: 0, values: rest.defaults }),
					this.#looksOf(rest.model, { campfire: false, keys: rest.keys, state: 1, values: rest.defaults }),
				]);
				if (
					offLooks !== null &&
					onLooks !== null &&
					offLooks.near === null &&
					onLooks.near === null &&
					offLooks.away[0].states.join() !== onLooks.away[0].states.join()
				) {
					placed.placeLook(form, { alternatives: target.off }, offLooks.away[0]);
					placed.placeLook(form, { alternatives: target.on }, onLooks.away[0]);
					return true;
				}
			}
		}
		if (lift && !('reason' in lift)) {
			const posed = await this.#sources.attempt(
				form.prefab,
				async () =>
					readLifterLook(
						await this.#sources.context.resolver(),
						await this.#prefabs.root(form.prefab),
						{
							position: row.position,
							rotation: unityEulerQuaternion(row.rotation),
							scale: placed.scaleOf(form),
						},
						lift,
					),
				null,
			);
			if (posed === null) {
				this.#sources.report(
					placed.source,
					'lift prefab has no lift postmodel MonoBehaviour; drawn as saved',
				);
			} else {
				// the core component switches nothing, so without view states that do, the model keeps what's saved
				const closed = !looks.switches;
				const withLift = (look: SettledLook): SettledLook => ({
					...look,
					pose: {
						...look.pose,
						key: `${look.pose.key} ${posed.key}${closed ? ' closed' : ''}`,
						clips: [...look.pose.clips, posed.clip],
						closed,
					},
				});
				looks = { ...looks, away: looks.away.map(withLift), near: looks.near?.map(withLift) ?? null };
			}
		}
		const activation = `activation:${row.id}`;
		if (campfire) {
			this.#progressions.push(
				sceneControl({
					kind: 'activation',
					id: activation,
					name: 'Campfire',
					position: row.position,
					values: switchValues(
						`not activated (${looks.away[0].states.join(', ')})`,
						`activated (${looks.away[1].states.join(', ')})`,
					),
					default: 1,
					assumption: 'activated, as in a finished save: the player activates it, and the server keeps it',
				}),
			);
		}
		const nearness = `proximity:${row.id}`;
		if (looks.near !== null && radius !== null) {
			const states = (side: SettledLook[]) => unique(side.flatMap((look) => look.states)).join(', ');
			this.proximityControls.push(
				sceneControl({
					kind: 'proximity',
					id: nearness,
					name: campfire ? 'Campfire, player nearby' : row.template,
					position: row.position,
					values: switchValues(`away (${states(looks.away)})`, `within ${radius} m (${states(looks.near)})`),
					default: 0,
					assumption: 'follows the camera, as the game follows the player',
					source: {
						kind: 'camera',
						test: { kind: 'near', reaches: [{ position: [...row.position], radius }] },
					},
				}),
			);
		}
		for (const [i, away] of looks.away.entries()) {
			const requirements = campfire ? [{ control: activation, mask: 1 << i }] : [];
			const near = looks.near?.[i];
			if (near === undefined || near.states.join() === away.states.join()) {
				placed.placeLook(form, { alternatives: [requirements] }, away);
				continue;
			}
			placed.placeLook(form, { alternatives: [[...requirements, { control: nearness, mask: 1 }]] }, away);
			placed.placeLook(form, { alternatives: [[...requirements, { control: nearness, mask: 2 }]] }, near);
		}
		return true;
	}

	#looksOf(model: string, keys: LookKeys): Promise<InteractiveLooks | null> {
		const { campfire, state, values } = keys;
		const sources = this.#sources;
		return this.#looks.getOrInsertComputed(
			`${model} ${campfire} ${keys.keys.map((entry) => entry.key).join()} ${state} ${JSON.stringify([...values])}`,
			() =>
				sources.attempt(
					model,
					() => readInteractiveLooks(sources.context, sources.models.viewsOf(model), keys),
					null,
				),
		);
	}
}
