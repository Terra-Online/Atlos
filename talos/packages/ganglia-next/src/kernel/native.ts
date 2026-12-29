import { createHash } from 'node:crypto';

import type { FollowingSupport, PhysicalInput } from '@opendfieldmap/ganglia/solver';

import { encode, nativeInput, nativeLibrary } from '#@/src/kernel/binary.ts';
import type { Vec3 } from '#@/src/kernel/types.ts';
import type { Contact, Execution, Plan, Request, Rules } from '#@/src/kernel/types.ts';
import type { GroundArrival } from '#@/src/kernel/types.ts';

import { roofContains, shifted, vector } from '../../../ganglia/src/model/placement.ts';
import { supportBounds } from '../../../ganglia/src/model/supports.ts';

export type { Action, Checkpoint, Execution, Plan, Request, Rules } from '#@/src/kernel/types.ts';

// A placement can clear a path without supporting the player. Display only
// roofs touched by grounded samples in the validated layout. The native
// receipts separately bind moving devices to their selected poses.
function recordUsedBoxes(
  outcome: Extract<Execution, { status: 'valid' }>,
  supports: FollowingSupport[],
) {
  const points = [outcome.arrival.position];
  for (const segment of outcome.segments)
    if (segment.mode === 'walk') points.push(...segment.points);
  for (const step of outcome.steps) if (step.contact === 'ground') points.push(step.position);
  for (const { device, position } of outcome.placements) {
    const source = supports.find((box) => box.id === device);
    if (!source) continue;
    const delta = vector((axis) => position[axis] - source.spawn[axis]);
    const bodies = source.bodies.map((body) => body.map((point) => shifted(point, delta)));
    if (
      bodies.some((body) => {
        const height = Math.max(...body.map((point) => point[1]));
        return points.some(
          (point) => Math.abs(point[1] - height) <= 0.02 && roofContains(body, point),
        );
      })
    )
      outcome.supportBoxes.push({
        device,
        family: 'following-box',
        role: 'use',
        ...supportBounds(bodies),
      });
  }
}

function prepareInput(physical: PhysicalInput, profile: Rules) {
  const rules = profile;
  const { sha256 } = nativeLibrary();
  const input = nativeInput(physical, { rules });
  const digest = createHash('sha256').update(sha256);
  for (const part of input) {
    digest.update(String(part.length) + '\0');
    digest.update(part);
  }
  const binding = Object.freeze({ rules, implementation: sha256, snapshot: digest.digest('hex') });
  return { input, binding };
}

/** Check compatibility without constructing a second collision index. */
export function motionBinding(physical: PhysicalInput, profile: Rules = 'standard') {
  return prepareInput(physical, profile).binding;
}

/** Prepare once per loaded snapshot. Replay is synchronous and never starts a search. */
export function prepareMotion(physical: PhysicalInput, profile: Rules = 'standard') {
  const { library } = nativeLibrary();
  if (!library.NativeMotion) throw new Error('Missing motion executor. Rebuild with pnpm native.');
  const { input, binding } = prepareInput(physical, profile);
  const model = new library.NativeMotion(...input);
  const supports = physical.devices?.followingSupports;
  return {
    native: model,
    binding,
    rideEndpoints(connections: readonly string[]): ([Vec3, Vec3] | null)[] {
      const results = JSON.parse(model.rideEndpoints(connections)) as ([Vec3, Vec3] | null)[];
      if (results.length !== connections.length) throw new Error('Missing ride endpoints');
      return results;
    },
    /** Only authored arrivals receive the source's vertical settling allowance. */
    contacts(
      requests: readonly (GroundArrival | Vec3)[],
      placements?: Plan['placements'],
    ): Contact[] {
      const results = JSON.parse(
        model.contacts(encode(requests), placements?.length ? encode(placements) : undefined),
      ) as Contact[];
      if (results.length !== requests.length) throw new Error('Missing contact verdict');
      return results;
    },
    execute(requests: readonly Request[]): Execution[] {
      const outcomes = JSON.parse(model.execute(encode(requests))) as Execution[];
      if (outcomes.length !== requests.length) throw new Error('Missing motion verdict');
      if (supports?.length)
        for (const outcome of outcomes)
          if (outcome.status === 'valid' && outcome.placements.length)
            recordUsedBoxes(outcome, supports);
      return outcomes;
    },
  };
}
