import type { ModelStride } from '@atlos/endfield-formats/endfield/dynamic-scene';

export const pc164 = {
	buildGuid: '2954fa80-23c1-1579-2b22-4ecfd6d70418',
	contentHash: '23821a7611be5c0478dc4695d96fd74a',
};

export type ModelLayout = { contentHash: string; bytes: ModelStride };

/** Model rows gained UseLoadFade. Both strides can parse without throwing, so never guess from a read. */
export function modelStride(source: { guid: string; contentHash: string }, layout?: ModelLayout): ModelStride {
	const known = source.guid === pc164.buildGuid && source.contentHash === pc164.contentHash;
	if (
		layout !== undefined &&
		(!layout ||
			layout.contentHash !== source.contentHash ||
			(layout.bytes !== 96 && layout.bytes !== 104) ||
			(known && layout.bytes !== 96))
	) {
		throw new Error('Dynamic model layout conflicts with the installed build');
	}
	if (known) return 96;
	if (layout) return layout.bytes;
	throw new Error(
		`Unknown dynamic model layout for ${source.guid}. Set dynamicModel in the local config ` +
			`with contentHash "${source.contentHash}" and the verified row width (bytes: 96 or 104).`,
	);
}
