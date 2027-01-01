import type { ChunkSource } from '@endfield/install/world-index';

import { sceneStateControl } from '@endfield/game-data/game/state/scene-conditions';
import { type Visibility, type Requirement, streamAreaControl } from '@endfield/game-data/game/state/scene-control';

/**
 * @param sources the chunk files holding a piece of content (repeats are fine)
 * @returns when the game loads it, one alternative per file: the file's scene state and stream area; `null`
 *   when an always-loaded file of the default area holds it
 */
export const sourceVisibility = (sources: Iterable<ChunkSource>): Visibility | null => {
	const alternatives: Requirement[][] = [];
	for (const { sceneState, area } of sources) {
		const requirements: Requirement[] = [];
		if (sceneState !== 0) {
			requirements.push({ control: sceneStateControl(sceneState - 1), mask: 2 });
		}
		if (area !== 0) {
			requirements.push({ control: streamAreaControl(area), mask: 2 });
		}
		if (requirements.length === 0) {
			return null;
		}
		alternatives.push(requirements);
	}
	return { alternatives };
};
