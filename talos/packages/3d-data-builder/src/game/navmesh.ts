import { readNavTile } from '3d-data-builder/formats/unity/navmesh';
/* oxlint-disable no-await-in-loop -- release each asset before loading the next */
import {
	arrayField,
	bytesField,
	isObject,
	objectField,
	vector3Field,
} from '3d-data-builder/formats/unity/values';
import type { Context } from '3d-data-builder/install/context';
import { VfsGroup } from '3d-data-builder/install/vfs';

export async function readNavigation(ctx: Context, scene: string, limit = Infinity) {
	const resolver = await ctx.resolver(),
		build = await ctx.world.manifest();
	const prefix = `Assets/Beyond/DynamicAssets/Scenes/PC/${scene}/NavMeshChunks/`;
	const assets = [...(await ctx.world.pathHash()).entries()].filter(
		([, path]) => path.startsWith(prefix) && path.endsWith('_NavMeshChunkData.asset'),
	);
	if (!assets.length) {
		throw new Error('no navigation assets');
	}
	const stateFile = await ctx.vfs.find(
		VfsGroup.JsonData,
		`Data/Json/NavMesh/${scene}/NavMeshStateContainer.json`,
	);
	const states = stateFile
		? (await ctx.memoryPack()).decode(
				await stateFile.readVerified(),
				'Beyond_Gameplay_NavMeshStateContainerForMemoryPack',
			)
		: undefined;
	const rows = [];
	for (const [hash, path] of assets.slice(0, limit)) {
		const data = await resolver.read(await resolver.findUnique({ hash, path }, 238));
		const tiles = arrayField(data, 'm_NavMeshTiles').map((tile) => {
			if (!isObject(tile)) {
				throw new Error('invalid navmesh tile');
			}
			return readNavTile(bytesField(tile, 'm_MeshData'));
		});
		rows.push({
			asset: path.slice(prefix.length),
			position: vector3Field(data, 'm_Position'),
			rotation: objectField(data, 'm_Rotation'),
			settings: objectField(data, 'm_NavMeshBuildSettings'),
			tiles,
		});
	}
	const data = {
		version: 1,
		scene: scene,
		source: { buildGuid: build.guid, contentHash: build.contentHash },
		partial: rows.length !== assets.length,
		states,
		assets: rows,
	};
	return { data, totalAssets: assets.length };
}
