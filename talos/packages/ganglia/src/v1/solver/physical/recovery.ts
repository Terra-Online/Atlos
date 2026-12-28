import type { Vec3 } from '#@/src/geometry.ts';
import type { Action, Motion, Plan } from '#@/src/model/plan.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';
import type { Ruling } from '#@/src/v1/solver/motion.ts';
import { realignLaunch } from '#@/src/v1/solver/physical/devices.ts';

type Failure = Exclude<Ruling, { status: 'valid' }>;

export interface Recovery {
  input: PhysicalInput;
  motion: Motion;
  remaining?: number;
  truncated: boolean;
  checkDeadline?: () => void;
  onPlan?: (plan: Plan) => void;
}

/** The planner may suggest new controls. The same executor must validate
 * every trial from the actual arrival with the original query and layout. */
export function recover(
  state: Recovery,
  plan: Plan,
  failed: Failure,
  execute: (trial: Plan) => Ruling,
) {
  const { input, motion } = state;
  const tryPlan = (candidate: Plan) => {
    state.checkDeadline?.();
    const result = execute(candidate);
    // Refinement keeps the navigation proposal. Publish the actual controls
    // synchronously before it can reconsider the blocked walk.
    if (result.status === 'valid') state.onPlan?.(structuredClone(result.plan));
    return result;
  };
  if (failed.reason === 'launch-aim') {
    const adjusted = realignLaunch(input, motion, plan, failed.index);
    if (!adjusted) return;
    const result = tryPlan(adjusted);
    if (result.status === 'valid') return result;
    plan = adjusted;
    failed = result;
  }
  if (state.remaining === undefined || state.truncated) return;
  const { radius } = input.ground.options.profile;
  // A changed span must reach a later walk before it can seed another
  // proposal. A failure in its suffix never counts as a solution.
  search: while (failed.status === 'rejected' && blockedWalk(plan, failed)) {
    for (const { trial, index } of alternatives(motion, plan, failed.index, radius)) {
      if (!state.remaining) {
        state.truncated = true;
        return;
      }
      state.remaining--;
      const result = tryPlan(trial);
      if (result.status === 'valid') return result;
      if (result.status === 'rejected' && result.index > index && blockedWalk(trial, result)) {
        plan = trial;
        failed = result;
        continue search;
      }
    }
    break;
  }
}

export function blockedWalk(plan: Plan, { reason, index }: Failure) {
  return (
    plan.actions[index]?.mode === 'walk' &&
    (reason === 'collision' || reason === 'support' || reason === 'step')
  );
}

// Navigation edges often end on the lip of a hole. Try wider stances on
// the same walking run, without skipping an authored device or a flight.
function* alternatives(motion: Motion, plan: Plan, failed: number, radius: number) {
  const { actions } = plan;
  const chord = actions[failed];
  const span = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[2] - b[2]);
  let left = failed,
    right = failed;
  for (const width of [0, radius, 3 * radius, 6 * radius]) {
    const before = left,
      after = right;
    while (actions[left - 1]?.mode === 'walk' && span(actions[left].from!, chord.from!) < width)
      left--;
    while (actions[right + 1]?.mode === 'walk' && span(chord.to, actions[right].to) < width)
      right++;
    if (width && before === left && after === right) continue;
    const { from, sprint, dash } = actions[left];
    let to = actions[right + 1]?.from;
    if (!to) {
      const [contact] = motion.contacts([actions[right].to], plan.placements);
      if (!('feet' in contact)) continue;
      to = contact.feet;
    }
    for (const mode of ['walk', 'drop', 'jump'] as const) {
      if (mode === 'walk' && left === right) continue;
      if (mode === 'drop' && from![1] <= to[1]) continue;
      const action: Action =
        mode === 'walk'
          ? { mode, from, to, sprint, dash }
          : { mode, from, to, sprint, dash, takeoff: 'run' };
      const trial = { ...plan, actions: actions.toSpliced(left, right - left + 1, action) };
      yield { trial, index: left };
    }
  }
}
