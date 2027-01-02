import { readCollisionMesh } from '@atlos/endfield-formats/unity/collision-mesh';
import { readConvexMesh } from '@atlos/endfield-formats/unity/convex-mesh';
import { UnityClass } from '@atlos/endfield-formats/unity/serialized-file';
import { booleanField, bytesField } from '@atlos/endfield-formats/unity/values';

import { withContext } from '@atlos/endfield-install/context';
import { locateObject } from '@atlos/endfield-install/assets/assets';
import { jsonReplacer, save } from '@atlos/endfield-cli/helpers';

import type { InspectSubArgs } from './parser.ts';
import { resolveObjectArg } from '@atlos/endfield-cli/commands/inspect/shared';

/** @param args collision mesh selector and optional JSON output */
export const runInspectCollision = async (args: InspectSubArgs<'collision'>): Promise<void> => {
	await withContext(args.config, async (context) => {
		const resolver = await context.resolver();
		const ref = await resolveObjectArg(context, resolver, args.target, UnityClass.Mesh, {
			pathId: args.pathId,
			nameFilter: args.name,
		});
		const data = await resolver.read(ref);
		const convex = booleanField(data, 'm_CollisionMeshConvex');
		const mesh = convex
			? readConvexMesh(bytesField(data, 'm_BakedConvexCollisionMesh'))
			: readCollisionMesh(bytesField(data, 'm_BakedTriangleCollisionMesh'));
		console.log(
			JSON.stringify({
				vertices: mesh.vertices.length,
				convex,
				triangles: mesh.triangles.length,
				bounds: mesh.bounds,
			}),
		);
		if (args.output !== undefined) {
			const build = await context.world.manifest();
			await save(
				args.output,
				new TextEncoder().encode(
					JSON.stringify(
						{
							version: 1,
							source: { buildGuid: build.guid, contentHash: build.contentHash, object: locateObject(ref) },
							coordinates: 'local-unity',
							convex,
							mesh,
						},
						jsonReplacer,
					),
				),
			);
		}
	});
};
