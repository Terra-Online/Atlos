import { readFile } from 'node:fs/promises';

import { z } from 'zod';

import { routeQuerySchema } from '#@/bench/query-schema.ts';
import { sha256 } from '#@/src/scene-pack.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';

const vector = routeQuerySchema.shape.goal;
const n = z.number();
// Preserve optional device and movement facts for the model's own decoder.
const snapshot: z.ZodType<PhysicalInput> = z.looseObject({
  ground: z.looseObject({
    surfaces: z.array(z.looseObject({ id: z.string(), vertices: z.array(vector).min(3) })),
    options: z.looseObject({
      speed: n,
      maxVertical: n.nonnegative(),
      profile: z.object({ radius: n.positive(), height: n.positive() }),
      walls: z.array(
        z.looseObject({
          min: vector,
          max: vector,
          state: z.enum(['active', 'inactive', 'unknown']),
        }),
      ),
    }),
  }),
  collision: z.looseObject({ positions: z.array(n), indices: z.array(z.int().nonnegative()) }),
  movement: z.looseObject({
    model: z.looseObject({
      gravity: n,
      fallingGravity: n,
      maxJumpHeight: n,
      maxFallingSpeed: n,
      apexTime: n,
      maxHorizontalSpeed: n,
      startHorizontalSpeed: n,
      airOverspeedDeceleration: n,
      airAcceleration: n,
      airDeceleration: n,
    }),
    maxSlope: n,
    runAirSpeed: n,
    stepUp: n,
    stepDown: n,
  }),
  locomotion: z.looseObject({ speed: n, sprintSpeed: n, sprintAcceleration: n }),
});
const world = z.strictObject({
  scene: z.string().min(1),
  source: z.record(z.string(), z.json()),
  physical: snapshot,
});

function validate(value: unknown): asserts value is z.infer<typeof world> {
  // Native snapshot identities include the serialized field order. Validate
  // in place so schema traversal cannot reorder a previously bound world.
  world.parse(value);
}

/** The worker reads only normalized world facts. Measured queries and frozen
 * references are separate inputs owned by the client. */
export async function readWorld(file: string) {
  const bytes = await readFile(file);
  const parsed: unknown = JSON.parse(bytes.toString());
  validate(parsed);
  const { positions, indices } = parsed.physical.collision;
  if (positions.length % 3 || indices.length % 3 || indices.some((i) => i >= positions.length / 3))
    throw new Error('Invalid physical collision triangles');
  return { ...parsed, digest: sha256(bytes), inputBytes: bytes.length };
}
