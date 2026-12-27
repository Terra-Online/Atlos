import { createHash } from 'node:crypto';

import type { Execution, Request, Rules } from '#@/src/model/plan.ts';
import { encode, nativeInput, nativeLibrary } from '#@/src/native.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';

export type { Action, Checkpoint, Execution, Plan, Request, Rules } from '#@/src/model/plan.ts';

/** Prepare once per loaded snapshot. Replay is synchronous and never starts a search. */
export function prepareMotion(physical: PhysicalInput, profile: Rules = 'default') {
  const rules = profile === 'default' ? 'v1-reference' : profile;
  const { library, sha256 } = nativeLibrary();
  if (!library.NativeMotion)
    throw new Error('Missing motion executor. Rebuild with pnpm rust:v2:build.');
  const input = nativeInput(physical, { rules });
  const digest = createHash('sha256').update(sha256);
  for (const part of input) {
    digest.update(String(part.length) + '\0');
    digest.update(part);
  }
  const binding = Object.freeze({ rules, implementation: sha256, snapshot: digest.digest('hex') });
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
