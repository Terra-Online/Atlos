import { merge, object, or } from '@optique/core/constructs';
import { message } from '@optique/core/message';
import { optional, withDefault } from '@optique/core/modifiers';
import type { InferValue } from '@optique/core/parser';
import { argument, command, constant, option } from '@optique/core/primitives';
import { integer, string } from '@optique/core/valueparser';

import { ciRegExp, configOption, targetsOrStdin } from '../../parsers.ts';

const defaultLimit = withDefault(
	option('--limit', integer({ min: 1, metavar: 'N' }), {
		description: message`maximum rows to print`,
	}),
	100,
);

const dataPathsParser = merge(
	object({
		command: constant('data'),
		subcommand: constant('paths'),
		pattern: argument(ciRegExp(), {
			description: message`case-insensitive regex matching asset paths`,
		}),
		limit: defaultLimit,
		json: option('--json', { description: message`emit JSON array` }),
	}),
	configOption,
);

const dataResolveParser = merge(
	object({
		command: constant('data'),
		subcommand: constant('resolve'),
		json: option('--json', { description: message`emit JSON` }),
	}),
	targetsOrStdin('PATH|HASH'),
	configOption,
);

const dataTablesParser = merge(
	object({
		command: constant('data'),
		subcommand: constant('tables'),
		filter: optional(option('--filter', ciRegExp(), { description: message`filter table names by regex` })),
	}),
	configOption,
);

const dataTableParser = merge(
	object({
		command: constant('data'),
		subcommand: constant('table'),
		name: argument(string({ metavar: 'NAME' }), {
			description: message`SparkBuffer table name (e.g. DungeonTable)`,
		}),
		key: optional(
			option('--key', string({ metavar: 'KEY' }), { description: message`exact row key lookup` }),
		),
		filter: optional(option('--filter', ciRegExp(), { description: message`filter rows by regex` })),
		limit: defaultLimit,
		json: option('--json', { description: message`emit JSON` }),
	}),
	configOption,
);

const dataInteractivesParser = merge(
	object({
		command: constant('data'),
		subcommand: constant('interactives'),
		level: argument(string({ metavar: 'LEVEL|SCENE[,…]' }), {
			description: message`level id, scene name (all its levels), or comma-separated list`,
		}),
		id: optional(option('--id', string({ metavar: 'N' }), { description: message`interactive id filter` })),
		filter: optional(option('--filter', ciRegExp(), { description: message`filter interactives by regex` })),
		limit: defaultLimit,
		json: option('--json', { description: message`emit JSON` }),
	}),
	configOption,
);

/** parser for `ef data` */
export const dataParser = or(
	command('paths', dataPathsParser, {
		brief: message`search both path catalogs, with hashes and bundles`,
	}),
	command('resolve', dataResolveParser, {
		brief: message`resolve asset paths or hashes to their bundles and entries`,
	}),
	command('tables', dataTablesParser, {
		brief: message`list SparkBuffer tables in the Table group`,
	}),
	command('table', dataTableParser, {
		brief: message`read rows from a SparkBuffer table`,
	}),
	command('interactives', dataInteractivesParser, {
		brief: message`read MemoryPack interactive placements from LevelData`,
	}),
);

/** parsed arguments for `data` */
export type DataArgs = InferValue<typeof dataParser>;
