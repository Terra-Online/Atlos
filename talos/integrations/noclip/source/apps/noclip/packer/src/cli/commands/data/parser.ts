import { ciRegExp, configOption } from '3d-data-builder/cli/parsers';

import { merge, object, or } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { optional, withDefault } from '@optique/core/modifiers';
import type { InferValue } from '@optique/core/parser';
import { argument, command, constant, option } from '@optique/core/primitives';
import { integer, string } from '@optique/core/valueparser';

const defaultLimit = withDefault(
	option('--limit', integer({ min: 1, metavar: 'N' }), {
		description: message`maximum rows to print`,
	}),
	100,
);

const dataScriptsParser = merge(
	object({
		command: constant('data'),
		subcommand: constant('scripts'),
		level: argument(string({ metavar: 'LEVEL|SCENE[,…]' }), {
			description: message`level id, scene name (all its levels), or comma-separated list`,
		}),
		id: optional(option('--id', string({ metavar: 'N' }), { description: message`script id filter` })),
		filter: optional(option('--filter', ciRegExp(), { description: message`filter scripts by regex` })),
		limit: defaultLimit,
		json: option('--json', { description: message`emit JSON` }),
	}),
	configOption,
);

const dataViewStatesParser = merge(
	object({
		command: constant('data'),
		subcommand: constant('view-states'),
		model: optional(
			argument(ciRegExp('MODEL-RE'), {
				description: message`optional model name regex`,
			}),
		),
		emissive: optional(
			option('--emissive', ciRegExp(), { description: message`filter emissive entries by regex` }),
		),
		filter: optional(option('--filter', ciRegExp(), { description: message`filter entries by regex` })),
		limit: defaultLimit,
		json: option('--json', { description: message`emit JSON` }),
	}),
	configOption,
);

/** parser for `endfield-noclip data` */
export const dataParser = or(
	command('scripts', dataScriptsParser, {
		brief: message`read MemoryPack level scripts from LevelScriptData`,
	}),
	command('view-states', dataViewStatesParser, {
		brief: message`list ModelViewStateControllerData entries and their emissive configs`,
	}),
);

/** parsed arguments for `data` */
export type DataArgs = InferValue<typeof dataParser>;
