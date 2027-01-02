import { UnityClass } from '@atlos/endfield-formats/unity/serialized-file';

import type { Context } from '@atlos/endfield-install/context';

import type { AssetResolver, ObjectRef } from '@atlos/endfield-install/assets/assets';
import { RENDER_PIPELINE_QUAD_PATH } from '@atlos/endfield-install/assets/builtin-resources';

/**
 * @param context the install's world index
 * @param resolver asset resolver
 * @returns the render pipeline's unit quad, or null if it cannot be resolved
 */
export const findParticleQuad = async (
	context: Pick<Context, 'world'>,
	resolver: AssetResolver,
): Promise<ObjectRef | null> => {
	const [hash] = await context.world.hashesOf(RENDER_PIPELINE_QUAD_PATH);
	if (hash === undefined) {
		return null;
	}
	try {
		return await resolver.findUnique({ hash, path: RENDER_PIPELINE_QUAD_PATH }, UnityClass.Mesh);
	} catch {
		return null;
	}
};
