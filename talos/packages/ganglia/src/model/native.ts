import { createHash } from 'node:crypto';

import type { Execution, Request, Rules } from '#@/src/model/plan.ts';
import { encode, nativeInput, nativeLibrary } from '#@/src/native.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';

export type { Action, Checkpoint, Execution, Plan, Request, Rules } from '#@/src/model/plan.ts';

function prepareInput(physical: PhysicalInput, profile: Rules) {
  const rules = profile === 'default' ? 'v1-reference' : profile;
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
export function motionBinding(physical: PhysicalInput, profile: Rules = 'default') {
  return prepareInput(physical, profile).binding;
}

/** Prepare once per loaded snapshot. Replay is synchronous and never starts a search. */
export function prepareMotion(physical: PhysicalInput, profile: Rules = 'default') {
  const { library } = nativeLibrary();
  if (!library.NativeMotion)
    throw new Error('Missing motion executor. Rebuild with pnpm rust:v2:build.');
  const { input, binding } = prepareInput(physical, profile);
  const model = new library.NativeMotion(...input);
  return {
    binding,
    execute(requests: readonly Request[]): Execution[] {
      const outcomes = JSON.parse(model.execute(encode(requests))) as Execution[];
      if (outcomes.length !== requests.length) throw new Error('Missing motion verdict');
      return outcomes;
    },
  };
}
