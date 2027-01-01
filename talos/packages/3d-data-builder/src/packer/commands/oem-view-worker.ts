import { buildTileTree, openViewerPackage, pointPreview, type PointScratch } from '@endfield/noclip-viewer/offline';
import { workerData } from 'node:worker_threads';

import { companionStates, type Companion, type Point, type PointView } from '@endfield/noclip-format/oem';
import { isTerrainHole, TERRAIN_PAGE_SAMPLES, terrainHeight } from '@endfield/noclip-format/terrain';
import { tileAt, tileId } from '@endfield/noclip-format/tiles';

import { serve } from '../../workers.ts';
import { arrivalFraming } from '../game/arrival-view.ts';
import { firstViewBlobs } from '../game/first-view.ts';
import { offlineDecoder, packageSource } from './oem-view-source.ts';

export interface Scene {
	dir: string;
	scene: string;
	generation: string;
	preview?: boolean;
	companions: Map<string, Pick<Companion, 'controls' | 'missions'>>;
}

export interface Frame {
	subregion: string;
	position: Point['position'];
	level: number;
	picks: ReadonlyMap<number, number>;
	heights: Map<number, Uint16Array>;
	arrival?: Point['position'][];
}

export type Pose = Omit<PointView, 'key'>;

const data: Scene = workerData;
const { source, close } = packageSource(data.dir, data.scene);
const pkg = await openViewerPackage(source, () => {});
if (pkg.manifest.generation !== data.generation || pkg.manifest.scene.id !== data.scene) {
	throw new Error('package changed while framing ' + data.scene);
}
const decoder = offlineDecoder(pkg);
const focus = data.preview ? firstViewBlobs(pkg) : undefined;
const tree = buildTileTree(pkg.manifest, pkg.tree);
// The worker accepts one frame at a time. Nothing in a returned pose
// retains the temporary mesh used for occlusion and first-view scoring.
const scratch: PointScratch = { vertices: [], triangles: [] };
const terrain = pkg.manifest.terrain;
const partitions = new Map<string, ReturnType<typeof companionStates>>();

serve<Frame, Pose>(async ({ subregion, position, level, picks, heights, arrival }) => {
	let states = partitions.get(subregion);
	if (!states) {
		states = companionStates(pkg.manifest.states, data.companions.get(subregion)!);
		partitions.set(subregion, states);
	}
	const heightAt = (x: number, z: number): number | null => {
		if (!terrain) {
			return null;
		}
		for (let level = tree.terrainLeafLevel; level >= tree.terrainRootLevel; level--) {
			const node = tree.byId.get(tileId(tileAt(pkg.manifest.tree, level, x, z))),
				blob = node?.terrain?.blob;
			const samples = blob === undefined ? undefined : heights.get(blob);
			if (!node || !samples) {
				continue;
			}
			const side = TERRAIN_PAGE_SAMPLES,
				spacing = node.size / (side - 1),
				fx = Math.min(side - 1, Math.max(0, (x - node.minX) / spacing)),
				fz = Math.min(side - 1, Math.max(0, (z - node.minZ) / spacing));
			const sample = samples[Math.round(fz) * side + Math.round(fx)];
			return isTerrainHole(sample) ? null : terrainHeight(terrain, sample);
		}
		return null;
	};
	return pointPreview(
		pkg, decoder, position, states, level, picks, heightAt,
		new AbortController().signal, arrival ? arrivalFraming(arrival) : undefined, focus, scratch,
	);
}, close);
