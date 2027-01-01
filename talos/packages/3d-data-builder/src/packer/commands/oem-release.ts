import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';

import { cameraValues, NO_TRIGGER_MEMORY } from '@endfield/noclip-format/camera';
import { conditionResults, groupsShown, resolveSceneValues } from '@endfield/noclip-format/conditions';
import type { Point } from '@endfield/noclip-format/oem';
import type { StatesInfo } from '@endfield/noclip-format/states';
import { openTraversalPicksByIndex } from '@endfield/noclip-format/story';
import { areasShownIn, zonesAt, zonesAround } from '@endfield/noclip-format/stream-areas';

/**
 * @param path new companion file
 * @param value JSON data delivered in plain and Brotli representations
 */
export const writeJson = async (path: string, value: unknown) => {
	const data = Buffer.from(JSON.stringify(value));
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, data);
	await writeFile(
		path + '.br',
		brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 7 } }),
	);
};

/**
 * Resolve the same progression and visibility when baking, checking or repackaging a view.
 *
 * @param states scene and companion controls
 * @param point camera target
 * @param completed precomputed picks for all points in a partition
 * @returns the camera picks, visible groups and condition results that also gate light volumes
 */
export const viewState = (states: StatesInfo, point: Point, completed = openTraversalPicksByIndex(states.controls)) => {
	const areas = states.streamAreas;
	let visibleAreas: ReadonlySet<number> | null = null;
	if (areas) {
		let zones = zonesAt(areas, point.position);
		if (zones.size === 0) {
			zones = zonesAround(areas, point.position);
		}
		visibleAreas = areasShownIn(areas, zones);
	}
	const picks = new Map([
		...cameraValues(states.controls, point.position, visibleAreas, NO_TRIGGER_MEMORY).values,
		...completed,
	]);
	const loaded = conditionResults(states, resolveSceneValues(states, picks));
	return { picks, shown: groupsShown(states, loaded), loaded };
};
