import { createHash } from 'node:crypto';

import {
  encode,
  nativeInput,
  nativeLibrary,
  surfaceBuffers,
  type Library,
} from '#@/src/kernel/binary.ts';
import { recordUsedBoxes } from '#@/src/kernel/layout.ts';
import type {
  PhysicalInput,
  Vec3,
  Contact,
  Execution,
  Plan,
  Request,
  Rules,
  GroundArrival,
  Sweep,
  SweepResult,
} from '#@/src/kernel/types.ts';

export type { Action, Checkpoint, Execution, Plan, Request, Rules } from '#@/src/kernel/types.ts';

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
  return {
    ...executor(physical.devices?.followingSupports, new library.NativeMotion(...input)),
    binding,
  };
}

/** Search opens many transient windows for one immutable map. Transfer its
 * device catalog once and build only the requested geometry on each replay.
 * A replacement catalog gets its own facts, even at the same coordinates. */
export function prepareWindows(devices: PhysicalInput['devices'], rules: Rules) {
  const { library } = nativeLibrary();
  const catalog = devices ? new library.NativeDevices(encode(devices)) : undefined;
  return (physical: PhysicalInput) => {
    const shared = physical.devices === devices ? catalog : undefined;
    const input = nativeInput(shared ? { ...physical, devices: null } : physical, { rules });
    const model = new library.NativeMotion(...input, shared);
    const supports = physical.devices?.followingSupports;
    return {
      motion: executor(supports, model),
      withNavigation(surfaces: PhysicalInput['ground']['surfaces']) {
        return executor(supports, model.withNavigation(...surfaceBuffers(surfaces)));
      },
    };
  };
}

function executor(
  supports: NonNullable<PhysicalInput['devices']>['followingSupports'],
  model: InstanceType<Library['NativeMotion']>,
) {
  function run(requests: readonly Request[], prefix: boolean): Execution[] {
    const outcomes = JSON.parse(model.execute(encode(requests), prefix)) as Execution[];
    if (outcomes.length !== requests.length) throw new Error('Missing motion verdict');
    if (supports?.length)
      for (const outcome of outcomes)
        if (outcome.status === 'valid' && outcome.placements.length)
          recordUsedBoxes(outcome, supports);
    return outcomes;
  }
  return {
    native: model,
    sweeps(paths: readonly Sweep[]): SweepResult[] {
      return JSON.parse(model.sweeps(encode(paths)));
    },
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
    advance: (requests: readonly Request[]) => run(requests, true),
    execute: (requests: readonly Request[]) => run(requests, false),
  };
}
