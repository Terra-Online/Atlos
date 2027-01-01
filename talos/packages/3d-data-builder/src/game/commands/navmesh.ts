import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { withContext } from '3d-data-builder/install/context';

import { readNavigation } from '../navmesh.ts';

export const summary = 'export source-bound navigation tile topology without inventing player connectivity';

export const usage = 'usage: endfield-extract navmesh <scene> -o <file> [--limit n] --config <config>';

/**
 * @param args scene and output arguments @returns after decoding selected navigation assets; partial exports
 *   are explicitly marked
 */
export const run = async (args: string[], log = console.log): Promise<void> => {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			output: { type: 'string', short: 'o' },
			config: { type: 'string' },
			limit: { type: 'string' },
		},
	});
	if (positionals.length !== 1 || !values.output) {
		throw new Error(usage);
	}
	const limit = values.limit === undefined ? Infinity : Number(values.limit);
	if (!(limit > 0) || (limit !== Infinity && !Number.isInteger(limit))) {
		throw new Error('invalid limit');
	}

	await withContext(values.config, async (ctx) => {
		const { data, totalAssets } = await readNavigation(ctx, positionals[0], limit);
		await writeFile(values.output!, JSON.stringify(data));
		const { assets: rows } = data;
		log(
			JSON.stringify({
				assets: rows.length,
				totalAssets,
				polygons: rows.reduce((n, row) => n + row.tiles.reduce((m, tile) => m + tile.polygons.length, 0), 0),
			}),
		);
	});
};
