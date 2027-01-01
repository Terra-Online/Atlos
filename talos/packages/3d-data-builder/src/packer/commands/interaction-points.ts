import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { readLevels } from '3d-data-builder/levels';
import { withContext } from '3d-data-builder/install/context';

export const summary = 'export build-bound placed interaction triggers and unresolved override scopes';
export const usage = 'usage: endfield-extract interaction-points <scene> -o <file> --config <config>';

/** @param args scene, output and local install config @returns after exporting placed interaction rules */
export const run = async (args: string[], log = console.log): Promise<void> => {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { output: { type: 'string', short: 'o' }, config: { type: 'string' } },
	});
	if (positionals.length !== 1 || !values.output) {
		throw new Error(usage);
	}
	const scene = positionals[0];
	await withContext(values.config, async (ctx) => {
		const { interactions } = await readLevels(ctx, { interactions: scene });
		await writeFile(
			values.output!,
			JSON.stringify(interactions, (_, v) => (typeof v === 'bigint' ? String(v) : v)),
		);
		const { scope: _scope, runtimeState: _runtimeState, ...counts } = interactions.coverage;
		log(counts);
	});
};
