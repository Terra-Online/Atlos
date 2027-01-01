import type { TerrainSplatInfo } from '@endfield/noclip-format/terrain';

/**
 * @param info the package's layer palette and texture arrays
 * @param index four layer ordinals per cell, including the residual-weight channel
 * @returns every diffuse and normal blob the page can sample, deduplicated across slots and cells
 */
export const splatLayerBlobs = (info: TerrainSplatInfo, index: ArrayBuffer): Set<number> => {
	const blobs = new Set<number>();
	for (const ordinal of new Set(new Uint8Array(index))) {
		const { texture } = info.layers[ordinal];
		blobs.add(info.diffuse[texture]);
		blobs.add(info.normal[texture]);
	}
	return blobs;
};
