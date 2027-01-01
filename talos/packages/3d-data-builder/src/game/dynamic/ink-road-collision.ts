import {
	dynamicResourceSlice,
	type DynamicEntity,
} from '3d-data-builder/formats/endfield/dynamic-scene';
import { parseDynamicChunk } from '3d-data-builder/formats/endfield/init-chunk-data';
import { parseStreamingChunk } from '3d-data-builder/formats/endfield/streaming-chunk-data';
import type { Rect } from '@endfield/noclip-format/values';

import type { Context } from '3d-data-builder/install/context';
import type { CollisionInputs } from '../collision-ground.ts';
import { decodeCollisionRecords } from '../collision-inputs.ts';
import { GameState, gateCondition } from '../state/game-state.ts';
import { loadMapVariables } from '../state/scene-conditions.ts';

import { gridIdReach } from './dynamic-grids.ts';
import { DynamicFiles } from './dynamic-structures.ts';

/** Restrict this completed-facility assumption to the authored solid ink road family. */
export const isInkRoadCollider = (path: string | undefined): boolean =>
	path?.toLowerCase().startsWith('assets/beyond/arts/gameplay/pcg/inkbridge/road/models/') ?? false;

export function visibleInkRoadGroup(
	owner: DynamicEntity,
	index: number,
	states: ReadonlySet<number>,
	area: number,
): boolean {
	// The completed passage view admits the road even when its script starts with it hidden.
	// Other entity gates and unresolved logic poses still constrain the geometry.
	return (
		owner.scriptDefaultLoad !== null &&
		owner.resourceGroups[index].resources.type === 7 &&
		owner.resourceGroups[index].logicState === 0 &&
		[owner.states, owner.resourceGroups[index].states].every(
			(row) => !row.length || row.some((state) => states.has(state)),
		) &&
		[owner.areas, owner.resourceGroups[index].areas].every(
			(row) => !row.length || row.includes(0) || row.includes(area),
		)
	);
}

const intersects = (a: Rect, b: Rect): boolean =>
	a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;

type Selection = CollisionInputs['selection'] & { solidsOnly: true };

export async function collectInkRoadCollision(
	ctx: Context,
	scene: string,
	bounds: Rect,
	selection: Selection,
): Promise<CollisionInputs | null> {
	const read = await openInkRoadCollision(ctx, scene, selection);
	return read(bounds);
}

/** Type-7 resource groups bind collision to streamed ECS actors, not the paired VFX prefabs. */
export async function openInkRoadCollision(ctx: Context, scene: string, selection: Selection) {
	const dynamic = new DynamicFiles(ctx, scene);
	const { grids, owners } = await dynamic.readOwners();
	const states = new Set(
		(selection.sceneStates ?? [selection.sceneState]).filter((s) => s > 0).map((s) => s - 1),
	);
	// Many windows visit the same chunk. Keep its group index and lazy stream
	// for this scene, without retaining the renderer columns or any gate decision.
	const load = async (key: string) => {
		const { init, stream } = await dynamic.readEcsChunk(key);
		const chunk = parseDynamicChunk(init, stream);
		const groups = chunk.groups.map(({ bounds, ids }) => ({ bounds, ids }));
		let rows: ReturnType<typeof parseStreamingChunk> | undefined;
		return { groups, streaming: () => (rows ??= parseStreamingChunk(stream)) };
	};
	const chunks = new Map<string, ReturnType<typeof load>>();
	return async (bounds: Rect): Promise<CollisionInputs | null> => {
		const selected = owners.flatMap((owner) => {
			const entries = owner.resourceGroups.filter(
				({ resources }, index) =>
					resources.count > 0 &&
					visibleInkRoadGroup(owner, index, states, selection.area) &&
					intersects(gridIdReach(resources.grid), bounds),
			);
			return entries.length ? [{ gates: owner.gates.map(gateCondition), entries }] : [];
		});
		if (!selected.length) return null;
		const game = new GameState({ variables: await loadMapVariables(ctx.world, scene) });
		game.note(selected.flatMap((owner) => owner.gates));
		const groups = new Map<string, Set<number>>();
		for (const owner of selected) {
			if (!owner.gates.every((gate) => game.evaluate(gate))) continue;
			for (const { resources } of owner.entries) {
				const grid = grids.get(resources.grid);
				if (!grid) throw new Error(`missing dynamic collision grid ${resources.grid}`);
				for (const row of dynamicResourceSlice(grid.ecs, resources)) {
					const key = `${row.sceneIndex.toString().padStart(2, '0')}_${row.chunk.toString().padStart(8, '0')}`;
					groups.getOrInsertComputed(key, () => new Set()).add(row.index);
				}
			}
		}
		const paths = await ctx.world.pathLookup();
		const sourceFiles: string[] = [];
		const records = async function* () {
			for (const [key, indices] of groups) {
				const chunk = await chunks.getOrInsertComputed(key, load);
				const ids = new Set<number>();
				for (const index of indices) {
					const group = chunk.groups[index];
					if (!group) throw new Error(`missing dynamic collision group ${key}/${index}`);
					if (group.bounds) {
						const { center, extents } = group.bounds;
						if (
							!intersects(bounds, {
								minX: center[0] - extents[0],
								maxX: center[0] + extents[0],
								minZ: center[2] - extents[2],
								maxZ: center[2] + extents[2],
							})
						)
							continue;
					}
					for (const id of group.ids) ids.add(id);
				}
				if (!ids.size) continue;
				const streaming = chunk.streaming();
				const selectedRows = streaming.rows.flatMap((row) => {
					if (row.tag !== 2 || !ids.has(row.id)) return [];
					const properties = streaming.properties(row);
					return properties.some(({ value }) => value.type === 'asset' && isInkRoadCollider(paths(value.hash)))
						? [{ id: row.id, kind: row.tag, properties }]
						: [];
				});
				if (!selectedRows.length) continue;
				const name = `Data/DynamicStreaming/PC/Scene/${scene}/fb_streaming_${key}.bytes`;
				sourceFiles.push(name);
				yield { name, records: selectedRows };
			}
		};
		const decoded = await decodeCollisionRecords(
			ctx,
			selection,
			records(),
			(assets) => assets.length > 0 && assets.every((asset) => isInkRoadCollider(paths(BigInt(asset)))),
		);
		if (!decoded.actors.length) return null;
		const build = await ctx.world.manifest();
		return {
			version: 1,
			scene,
			cell: 'global',
			selection,
			source: { buildGuid: build.guid, contentHash: build.contentHash },
			coverage: {
				complete: false,
				remaining: [],
				scope: 'scripted-ink-road-ecs',
				files: sourceFiles,
			},
			...decoded,
		};
	};
}
