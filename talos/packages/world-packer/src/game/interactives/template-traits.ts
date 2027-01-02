import { FormatError } from '@atlos/endfield-formats/binary/binary-reader';
import type { MemoryPackValue } from '@atlos/endfield-formats/endfield/memory-pack';

import { type AnimatorStart, animatorStart } from './animator-starts.ts';
import { type MatchedBlackboardContributor, matchBlackboardContributors } from './blackboard-contributors.ts';
import { telescopicPieces } from './bridges.ts';
import { CRANE_TOWER_COMPONENTS } from './crane-tower.ts';
import { isAutoMovePlatform } from './curve-move.ts';
import { DOODAD_GRADE_COMPONENTS } from './doodad-grades.ts';
import { DOOR_COMPONENTS } from './doors.ts';
import { ELECTRIC_FENCE_COMPONENTS } from './electric-fences.ts';
import type { FacilitySources } from './facility-sources.ts';
import { JUMP_MACHINE_COMPONENTS, JUMP_MACHINE_VERTICAL_COMPONENTS } from './jump-pads.ts';
import { LIFTER_CORE_COMPONENTS } from './lifters.ts';
import { REGION_WALL_COMPONENTS } from './region-walls.ts';
import { CAMPFIRE_COMPONENTS, type PlayerKey, playerKeys } from './rest-looks.ts';
import {
	type EntityProperties,
	entityProperties,
	hasComponent,
	type StartState,
	startState,
} from './template-data.ts';

/**
 * what a single-model template's file says it is. doors, region walls and telescopic bridges are exclusive,
 * in that order; every other template carries what its components ask of its look
 */
export type TemplateTraits =
	| { kind: 'door' | 'regionWall' }
	| { kind: 'telescopic'; pieces: number }
	| {
			kind: 'other';
			destructible?: boolean;
			campfire: boolean;
			keys: PlayerKey[];
			animator: AnimatorStart | null;
			start: StartState | null;
			/** a jump pad's decoded template, `null` for other templates */
			jumpPad: MemoryPackValue | null;
			/** a vertical jump pad's decoded template, `null` for other templates */
			verticalPad: MemoryPackValue | null;
			/** a laser gate's decoded template, `null` for other templates */
			electricFence: MemoryPackValue | null;
			/** an auto-moving platform's decoded template, `null` for other templates */
			autoMove: MemoryPackValue | null;
			/** matched view-state blackboard contributors (spore mushroom, vertical rope, fixable robot, …) */
			blackboard: MatchedBlackboardContributor[];
			/** a crane tower's decoded template, `null` for other templates */
			craneTower: MemoryPackValue | null;
			/** a lift's decoded template, `null` for other templates */
			lifter: MemoryPackValue | null;
			/** whether its model is swapped for a graded doodad's form */
			doodadGrade: boolean;
			entity: EntityProperties | null;
	  };

/** the traits of a template that can't be read, which is drawn as saved */
const UNREADABLE: TemplateTraits = {
	kind: 'other',
	campfire: false,
	keys: [],
	animator: null,
	start: null,
	jumpPad: null,
	verticalPad: null,
	electricFence: null,
	autoMove: null,
	blackboard: [],
	craneTower: null,
	lifter: null,
	doodadGrade: false,
	entity: null,
};

/** a template file's traits, or why they couldn't be read */
export type TraitsRead = TemplateTraits | { failure: string };

/**
 * @param template a decoded interactive template
 * @param path its file, for errors
 * @returns what it says it is, or the format error that stopped it being read
 */
export const readTemplateTraits = (template: MemoryPackValue, path: string): TraitsRead => {
	if (hasComponent(template, DOOR_COMPONENTS)) {
		return { kind: 'door' };
	}
	if (hasComponent(template, REGION_WALL_COMPONENTS)) {
		return { kind: 'regionWall' };
	}
	let pieces;
	try {
		pieces = telescopicPieces(template, path);
	} catch (error) {
		if (!(error instanceof FormatError)) {
			throw error;
		}
		return { failure: error.message };
	}
	if (pieces !== null) {
		return { kind: 'telescopic', pieces };
	}
	return {
		kind: 'other',
		destructible: hasComponent(template, ['_InteractiveDestructibleComponentDataForMemoryPack']),
		campfire: hasComponent(template, CAMPFIRE_COMPONENTS),
		keys: playerKeys(template),
		animator: animatorStart(template),
		start: startState(template),
		jumpPad: hasComponent(template, JUMP_MACHINE_COMPONENTS) ? template : null,
		verticalPad: hasComponent(template, JUMP_MACHINE_VERTICAL_COMPONENTS) ? template : null,
		electricFence: hasComponent(template, ELECTRIC_FENCE_COMPONENTS) ? template : null,
		autoMove: isAutoMovePlatform(template) ? template : null,
		blackboard: matchBlackboardContributors(template),
		craneTower: hasComponent(template, CRANE_TOWER_COMPONENTS) ? template : null,
		lifter: hasComponent(template, LIFTER_CORE_COMPONENTS) ? template : null,
		doodadGrade: hasComponent(template, DOODAD_GRADE_COMPONENTS),
		entity: entityProperties(template),
	};
};

/**
 * template traits by data file, read with the templates' models. a file whose traits couldn't be read is
 * reported when they're first asked for, so diagnostics follow the order the kinds meet templates in
 */
export class TemplateTraitsReader {
	readonly #sources: FacilitySources;
	readonly #traits: ReadonlyMap<string, TraitsRead>;
	readonly #reported = new Set<string>();

	/**
	 * @param sources where unreadable templates are reported
	 * @param traits by data file, the traits of every single-model template
	 */
	constructor(sources: FacilitySources, traits: ReadonlyMap<string, TraitsRead>) {
		this.#sources = sources;
		this.#traits = traits;
	}

	/**
	 * @param data a single-model template's data file
	 * @returns its traits; those of a plain model when it can't be read
	 * @throws {Error} if the file's traits weren't read with its models
	 */
	of(data: string): TemplateTraits {
		const traits = this.#traits.get(data);
		if (traits === undefined) {
			throw new Error(`no traits read for ${data}`);
		}
		if (!('failure' in traits)) {
			return traits;
		}
		if (!this.#reported.has(data)) {
			this.#reported.add(data);
			this.#sources.report(data, traits.failure);
		}
		return UNREADABLE;
	}
}
