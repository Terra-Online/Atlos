import type { Context } from '3d-data-builder/install/context';
import { VfsGroup } from '3d-data-builder/install/vfs';

export async function mapRegions(ctx: Context) {
	const file = await ctx.vfs.find(VfsGroup.JsonData, 'Data/Json/GameplayConfig/MapRegionTable.json');
	if (!file) {
		throw new Error('missing MapRegionTable');
	}
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- source table, strict output validation before writing
	const table = JSON.parse(new TextDecoder().decode(await file.readVerified())) as Record<
		string,
		{
			levelId: string;
			mapRegionType: number;
			tierIndex: number;
			priority: number;
			shapeList: {
				shapeType: number;
				position: { x: number; y: number; z: number };
				rotation: { x: number; y: number; z: number };
				size: { x: number; y: number; z: number };
				radius: number;
				polyLinePoints: { x: number; y: number }[];
			}[];
		}[]
	>;
	return Object.values(table).flat();
}
