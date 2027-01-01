import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { withContext } from '3d-data-builder/install/context';

import { readMovement } from '../movement-settings.ts';

export const summary = 'export build-bound player movement settings separately from AI navigation settings';
export const usage = 'usage: endfield-extract movement-settings -o <file> --config <config>';

/**
 * @param args output and local installation arguments
 * @returns after exporting movement assets and their variants without treating them as verified motion links
 * @throws if a required settings asset is missing or cannot be decoded
 */
export const run = async (args: string[], log = console.log): Promise<void> => {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { output: { type: 'string', short: 'o' }, config: { type: 'string' } },
	});
	if (positionals.length || !values.output) {
		throw new Error(usage);
	}

	await withContext(values.config, async (ctx) => {
		const data = await readMovement(ctx);
		await writeFile(
			values.output!,
			JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? String(v) : v)),
		);
		const { assets, characters, sustainedSprint } = data;
		log(
			JSON.stringify({
				assets: assets.length,
				characters: characters.length,
				sustainedSprint,
				motionValidation: 'unresolved',
			}),
		);
	});
};
