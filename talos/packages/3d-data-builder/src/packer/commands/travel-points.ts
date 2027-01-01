import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { readLevels } from '3d-data-builder/levels';
import { withContext } from '3d-data-builder/install/context';

export const summary = 'export map teleport landing positions; availability remains a player-state input';
export const usage = 'usage: endfield-extract travel-points -o <file> --config <config>';

/** @param args output and install config @returns after exporting authored camp landing positions */
export const run = async (args: string[], log = console.log): Promise<void> => {
	const { values } = parseArgs({
		args,
		options: { output: { type: 'string', short: 'o' }, config: { type: 'string' } },
	});
	if (!values.output) {
		throw new Error(usage);
	}
	await withContext(values.config, async (ctx) => {
		const { travel } = await readLevels(ctx, { travel: true });
		await writeFile(values.output!, JSON.stringify(travel));
		log(
			JSON.stringify({
				points: travel.points.length,
				bases: travel.points.filter((p) => p.kind === 'base').length,
				unmapped: travel.unmapped.length,
			}),
		);
	});
};
