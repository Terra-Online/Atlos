import type { AssetRef as BaseAssetRef } from '@atlos/endfield-install/assets/assets';

import type { RendererMotion } from '../game/prefabs/prefab.ts';

import type { SyntheticMesh } from './synthetic-mesh.ts';

/** an {@link BaseAssetRef} extended with packer-only geometry modifiers (poses, animations, synthetic meshes) */
export interface AssetRef extends BaseAssetRef {
	/** mesh-space to prefab-space skinning matrices for a baked authored pose */
	pose?: Float32Array[];
	/** the looping animation the mesh plays instead of a baked pose */
	motion?: RendererMotion;
	/** a mesh the packer makes itself (see `syntheticMesh`); the asset then reads nothing from the install */
	synthetic?: SyntheticMesh;
}
