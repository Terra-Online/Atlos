import { jumpConnection, runOffConnection } from '#@/src/model/flight.ts';
import { findGoalHit } from '#@/src/model/goals.ts';
import { createLocomotionRules } from '#@/src/model/locomotion.ts';
import type { Checkpoint } from '#@/src/model/plan.ts';
import { createPhysicalWorld } from '#@/src/model/world.ts';
import type { BoostUse, Segment } from '#@/src/movement.ts';
import { arrivalProjection } from '#@/src/v1/solver/physical/source-contact.ts';
import type { Observation, Scenario } from '#@/test/conformance/cases.ts';

// Only the controls exercised by the fixed cases. This calls the TS action
// primitives directly so a change in route search cannot move the reference.
export function reference({ physical, query, actions }: Scenario): Observation {
  const world = createPhysicalWorld(physical, 'complete').configured();
  const rules = createLocomotionRules(physical.locomotion);
  const start = query.starts[0];
  const projected = arrivalProjection(physical, start).projectArrival(physical.ground.surfaces);
  const contact = start.groundRange ? null : world.standing(start.position);
  // A projected navigation surface has no clearance. The capsule must stand
  // above the face, even when its height exactly matches collision geometry.
  const from =
    contact ??
    (projected &&
      world.standing([
        projected.position[0],
        projected.position[1] + 0.005,
        projected.position[2],
      ]));
  if (!from) return { status: 'rejected', reason: 'support', index: 0 };
  let position = from,
    state = rules.initial(),
    elapsed = 0;
  const steps: Checkpoint[] = [],
    consumed: string[] = [];
  let boost: BoostUse | undefined,
    expires = 0;
  for (const [index, action] of actions.entries()) {
    const { mode, to, sprint, dash } = action;
    let segment: Segment;
    if (mode === 'walk') {
      const target = world.standing(to);
      const points = target && world.walkTrace(position, target);
      if (!points) return { status: 'rejected', reason: 'support', index };
      segment = { mode, points, times: [], ...(boost && expires > elapsed + 1e-9 && { boost }) };
    } else {
      const { model, runAirSpeed } = physical.movement;
      const maxHorizontalSpeed = sprint
        ? model.maxHorizontalSpeed
        : Math.min(runAirSpeed, model.maxHorizontalSpeed);
      if (action.boost && (!boost || boost.id !== action.boost || expires <= elapsed))
        return { status: 'rejected', reason: 'boost', index };
      const multiplier = action.boost ? boost!.multiplier : 1;
      const options = {
        ...action.control,
        ...model,
        maxHorizontalSpeed: maxHorizontalSpeed * multiplier,
        startHorizontalSpeed:
          (sprint
            ? model.startHorizontalSpeed
            : Math.min(maxHorizontalSpeed, model.startHorizontalSpeed)) * multiplier,
        sweep: world.world.sweepCapsule,
        profile: physical.ground.options.profile,
        walls: physical.ground.options.walls,
        ...(query.interaction?.airborne && {
          collection: { target: query.goal, interaction: query.interaction },
        }),
      };
      const arc =
        mode === 'run-off'
          ? runOffConnection(position, to, {
              ...options,
              world: world.world,
              maxSlope: physical.movement.maxSlope,
            })
          : jumpConnection(position, to, { ...options, mode });
      if (!arc) return { status: 'rejected', reason: 'flight', index };
      segment = { ...arc, ...(sprint && { requiredGait: 'sprint' }) };
    }
    const scheduled = rules.advance([segment], state, { allowSprint: sprint, allowDash: dash });
    if (!scheduled) return { status: 'rejected', reason: 'gait', index };
    elapsed += scheduled.duration;
    state = scheduled.state;
    position = segment.points.at(-1)!;
    // The pad fixture puts entry and expiry exactly at control boundaries.
    for (const device of physical.devices?.devices ?? []) {
      if (device.kind !== 'accelerate' || !device.goal || consumed.includes(device.id)) continue;
      const hit = findGoalHit(segment.points, device.goal.position, device.goal.interaction);
      if (!hit) continue;
      if (
        hit.index !== segment.points.length - 1 ||
        Math.abs(hit.fraction - 1) > 1e-8 ||
        typeof device.duration !== 'number'
      )
        throw new Error('Expected a boundary pickup');
      consumed.push(device.id);
      boost = { id: device.id, duration: device.duration, multiplier: device.boostMultiplier };
      expires = elapsed + device.duration;
    }
    const airborne =
      mode !== 'walk' &&
      query.interaction?.airborne &&
      findGoalHit(segment.points, query.goal, query.interaction);
    if (airborne && index + 1 !== actions.length)
      return { status: 'rejected', reason: 'after-goal', index };
    if (!airborne && query.interaction?.airborne && index + 1 === actions.length)
      return { status: 'rejected', reason: 'goal', index };
    if (!airborne && !world.standing(position))
      return { status: 'rejected', reason: 'support', index };
    steps.push({
      position,
      elapsed,
      state: { dashCount: 0, dashCooldown: 0, dashRemaining: 0, ...state },
      contact: airborne ? 'air' : 'ground',
      consumed: [...consumed],
      remaining: Math.max(0, expires - elapsed),
    });
  }
  return { status: 'valid', cost: start.cost + elapsed, steps };
}
