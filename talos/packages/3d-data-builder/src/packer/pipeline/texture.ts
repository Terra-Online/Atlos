import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveObjectArg } from '3d-data-builder/cli/commands/inspect/shared';
import { UnityClass } from '3d-data-builder/formats/unity/serialized-file';
import { loadTexture } from '3d-data-builder/install/assets/asset-decode';
import type { Context } from '3d-data-builder/install/context';

import { convertTexture } from './compile/textures.ts';

/** Resolve a single game asset without discovering scene instances or building material tables. */
export async function writeTexture(ctx: Context, asset: string, dir: string, maxSize?: number) {
	const resolver = await ctx.resolver();
	const ref = await resolveObjectArg(ctx, resolver, asset, UnityClass.Texture2D, {
		pathId: undefined,
		nameFilter: undefined,
	});
	const texture = await loadTexture(resolver, ref);
	let skip = 0;
	if (maxSize !== undefined) {
		const edge = Math.max(texture.width, texture.height, texture.kind === '3d' ? texture.depth : 1);
		if (!Number.isSafeInteger(maxSize) || maxSize < 1) throw new Error('Invalid texture limit');
		while (skip + 1 < texture.levels.length && (edge >> skip) > maxSize) skip++;
	}
	const { pieces, ...metadata } = convertTexture(skip === 0 ? texture : {
		...texture,
		width: Math.max(1, texture.width >> skip),
		height: Math.max(1, texture.height >> skip),
		depth: texture.kind === '3d' ? Math.max(1, texture.depth >> skip) : texture.depth,
		levels: texture.levels.slice(skip),
	});
	const index = await Promise.all(pieces.map(async ({ firstLevel, levelCount, data }, i) => {
		const file = 'mip-' + i + '.bin';
		await writeFile(join(dir, file), data, { flag: 'wx' });
		return { file, firstLevel, levelCount };
	}));
	await writeFile(join(dir, 'texture.json'), JSON.stringify({ asset, name: texture.name, ...metadata, pieces: index }));
}
