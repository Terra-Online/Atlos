import { ciRegExp, configOption, pathIdOption, pickOption, targetsOrStdin } from '3d-data-builder/cli/parsers';

import { merge, object, or } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { optional, withDefault } from '@optique/core/modifiers';
import type { InferValue } from '@optique/core/parser';
import { argument, command, constant, option } from '@optique/core/primitives';
import { choice, string } from '@optique/core/valueparser';

const objectFilterOptions = object({
	pathId: pathIdOption,
	name: optional(option('--name', ciRegExp(), { description: message`filter object names by regex` })),
});

const inspectPrefabParser = merge(
	object({
		command: constant('inspect'),
		subcommand: constant('prefab'),
		effectLod: withDefault(
			option('--effect-lod', choice(['camera', 'proxy', 'none'] as const), {
				description: message`effect LOD branch to inspect`,
			}),
			'camera',
		),
		particles: option('--particles', {
			description: message`include raw ParticleSystem module details`,
		}),
		json: option('--json', { description: message`emit JSON` }),
	}),
	objectFilterOptions,
	targetsOrStdin('OBJECT'),
	configOption,
);

const inspectMaterialParser = merge(
	object({
		command: constant('inspect'),
		subcommand: constant('material'),
		all: option('--all', { description: message`inspect every matching material in a bundle` }),
		prop: optional(option('--prop', ciRegExp(), { description: message`filter shader properties by regex` })),
		allProps: option('--all-props', { description: message`include undeclared and default properties` }),
		pick: pickOption,
	}),
	objectFilterOptions,
	targetsOrStdin('OBJECT'),
	configOption,
);

const inspectCollisionParser = merge(
	object({
		command: constant('inspect'),
		subcommand: constant('collision'),
		target: argument(string({ metavar: 'OBJECT' }), { description: message`mesh with cooked collision` }),
		output: optional(
			option('-o', '--output', string({ metavar: 'FILE' }), {
				description: message`write decoded collision geometry to a JSON file`,
			}),
		),
	}),
	objectFilterOptions,
	configOption,
);

const inspectWaterConfigParser = merge(
	object({
		command: constant('inspect'),
		subcommand: constant('water-config'),
	}),
	objectFilterOptions,
	targetsOrStdin('OBJECT'),
	configOption,
);

/** parser for `endfield-noclip inspect` */
export const inspectParser = or(
	command('prefab', inspectPrefabParser, {
		brief: message`inspect prefab hierarchy, renderers, particles, lights, and env volumes`,
	}),
	command('material', inspectMaterialParser, {
		brief: message`inspect shader-declared properties, textures, and packed surface description`,
	}),
	command('collision', inspectCollisionParser, {
		brief: message`inspect cooked triangle or convex collision geometry`,
	}),
	command('water-config', inspectWaterConfigParser, {
		brief: message`inspect surface WaterConfig or Global_Water_Config as JSON`,
	}),
);

/** parsed arguments for `inspect` */
export type InspectArgs = InferValue<typeof inspectParser>;

/** parsed arguments for a specific `inspect` subcommand */
export type InspectSubArgs<S extends InspectArgs['subcommand']> = Extract<InspectArgs, { subcommand: S }>;
