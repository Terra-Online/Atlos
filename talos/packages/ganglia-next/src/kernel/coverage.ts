import { Failure } from '#@/src/kernel/failure.ts';
import type { PhysicalInput, Vec3 } from '#@/src/kernel/types.ts';

export function coverage(ground: PhysicalInput['ground']) {
  const build = ground.build;
  const bounds = build?.bounds;
  const span = (build?.cellSize ?? 0) * (build?.tileCells ?? 0);
  const tiles = ground.tiles ?? build?.tiles;
  const key = ({ x, z }: { x: number; z: number }) => x + ',' + z;
  const loaded = new Set(tiles?.map(key)),
    missing = new Set(ground.missingTiles?.map(key));
  if ((tiles && !(span > 0)) || (!tiles && missing.size) || [...missing].some((k) => loaded.has(k)))
    throw new Error('Invalid tile coverage');
  return (a: Vec3, b: Vec3, radius = ground.options.profile.radius) => {
    const left = Math.min(a[0], b[0]) - radius,
      right = Math.max(a[0], b[0]) + radius;
    const near = Math.min(a[2], b[2]) - radius,
      far = Math.max(a[2], b[2]) + radius;
    if (
      bounds &&
      (left < bounds.min[0] || right > bounds.max[0] || near < bounds.min[1] || far > bounds.max[1])
    )
      throw new Failure('unloaded', 'missing');
    if (!tiles) return;
    for (let x = Math.floor(left / span); x <= Math.floor(right / span); x++)
      for (let z = Math.floor(near / span); z <= Math.floor(far / span); z++) {
        const k = key({ x, z });
        if (!loaded.has(k))
          throw new Failure(missing.has(k) ? 'source-missing' : 'unloaded', 'missing');
      }
  };
}
