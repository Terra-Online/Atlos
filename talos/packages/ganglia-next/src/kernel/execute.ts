import { findGoalHit } from '@opendfieldmap/ganglia-data/model';
import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import { carriers, rideEndpoints } from '#@/src/kernel/carriers.ts';
import { Failure, reject } from '#@/src/kernel/failure.ts';
import { climb, flight } from '#@/src/kernel/flight.ts';
import { type Terrain } from '#@/src/kernel/ground.ts';
import { layouts, recordUsedBoxes } from '#@/src/kernel/layout.ts';
import { timeline } from '#@/src/kernel/timeline.ts';
import type {
  Contact,
  Execution,
  Motion,
  PhysicalInput,
  Request,
  RouteQuery,
  Rules,
  Segment,
  Vec3,
  Checkpoint,
} from '#@/src/kernel/types.ts';

function goal(query: RouteQuery, p: Vec3) {
  return query.interaction && findGoalHit([p, p], query.goal, query.interaction);
}

// Clip to a supported interaction before pricing the walk. A vertical lift
// between poses is not itself a place where the player can stand.
function walk(world: Terrain, query: RouteQuery, from: Vec3, to: Vec3): Segment {
  const g = query.interaction;
  const entry = (a: Vec3, b: Vec3) => {
    if (!g) return;
    const hit = findGoalHit([a, b], query.goal, g);
    if (!hit) return;
    const p = hit.fraction === 1 ? b : hit.position;
    const feet = world.standing(p);
    if (!feet || distance(feet, p) > 1e-6) return;

    // Roundoff at the boundary may put the computed point just outside.
    const f = Math.min(1, hit.fraction + 1e-8 / Math.max(distance(a, b), 1e-12));
    const inside: Vec3 =
      f === 1 ? b : [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    if (goal(query, inside)) return inside;
    if (goal(query, p)) return p;
  };
  const points = world.walk(from, entry(from, to) ?? to);
  if (g)
    for (let i = 1; i < points.length; i++) {
      const p = entry(points[i - 1], points[i]);
      if (p) {
        points[i] = p;
        points.length = i + 1;
        break;
      }
    }
  return { mode: 'walk', points, times: [] };
}

function execute(
  layout: ReturnType<typeof layouts>,
  { query, plan }: Request,
  profile: Rules,
  requireGoal: boolean,
): Execution {
  let index = 0;
  try {
    const g = query.interaction;
    if (
      g &&
      (g.radius < 0 ||
        (g.maxVertical ?? 0) < 0 ||
        (g.facing
          ? !g.halfAngle ||
            g.halfAngle < 0 ||
            g.halfAngle > 90 ||
            !Math.hypot(g.facing[0], g.facing[2])
          : g.halfAngle !== undefined))
    )
      reject('interaction');
    const starts = query.starts.filter((s) => s.id === plan.start);
    if (starts.length !== 1) reject('start');
    const start = starts[0];
    const world = layout(plan.placements);
    const support = carriers(world);
    const arrival = { ...start, position: world.arrival(start) };
    let p = arrival.position;
    if (plan.actions.length && goal(query, p)) reject('after-goal');
    if (
      !plan.actions.length ||
      (plan.actions[0].mode !== 'walk' && plan.actions[0].mode !== 'ride')
    )
      support.isolated(p);
    const clock = timeline(world.input, profile, p, query.initial);
    const steps: Checkpoint[] = [];
    let airborne = false;
    for (const [i, action] of plan.actions.entries()) {
      index = i;
      if (action.from && distance(p, action.from) > 1e-6) {
        const feet = world.standing(action.from);
        if (!feet || distance(feet, action.from) > 0.025 || distance(feet, p) > 1e-6)
          reject('seam');
      }
      let segment: Segment;
      let grounded = 0;
      airborne = false;
      if (action.mode === 'walk') segment = walk(world, query, p, action.to);
      else if (action.mode === 'rope') segment = climb(world, action.connection, p, action.to);
      else if (action.mode === 'ride') segment = support.board(action.connection, p, action.to);
      else
        ({ segment, airborne, grounded } = flight(
          world,
          query,
          p,
          action,
          clock,
          requireGoal && i === plan.actions.length - 1,
        ));
      if (segment.mode === 'walk') support.onFoot(segment);
      else if (action.mode !== 'ride') {
        if (grounded > 1) support.onFoot({ ...segment, points: segment.points.slice(0, grounded) });
        support.release();
      }
      const step = clock.step(segment, action, airborne);
      steps.push(step);
      p = step.position;
      const next = plan.actions[i + 1];
      if (
        action.mode !== 'walk' &&
        action.mode !== 'ride' &&
        !airborne &&
        next?.mode !== 'walk' &&
        next?.mode !== 'ride'
      )
        support.isolated(p);
      if (i + 1 < plan.actions.length && (airborne || goal(query, p))) reject('after-goal');
    }
    if (requireGoal && query.interaction) {
      if (!airborne && !goal(query, p)) reject('goal');
    } else if (requireGoal) {
      let end: Vec3;
      try {
        end = world.project(query.goal);
      } catch (e) {
        if (e instanceof Failure) return { status: 'rejected', reason: 'goal', index };
        throw e;
      }
      if (distance(p, end) > 1e-6) reject('goal');
    }
    const outcome: Extract<Execution, { status: 'valid' }> = {
      status: 'valid',
      arrival,
      placements: plan.placements ?? [],
      boosts: clock.pickups,
      supportBoxes: support.receipts(),
      cost: start.cost + clock.elapsed,
      steps,
      segments: clock.segments,
    };
    recordUsedBoxes(outcome, world.input.devices?.followingSupports ?? []);
    return outcome;
  } catch (error) {
    if (error instanceof Failure) return error.verdict(index);
    throw error;
  }
}

export function prepareTypeScript(input: PhysicalInput, profile: Rules = 'standard'): Motion {
  const layout = layouts(input);
  return {
    sweeps(paths) {
      const world = layout();
      return paths.map(([a, b]) => {
        try {
          return world.blocked(a, b) ? 'collision' : 'clear';
        } catch (e) {
          if (e instanceof Failure && e.status === 'missing')
            return e.message === 'unloaded' ? 'unloaded' : 'source-missing';
          throw e;
        }
      });
    },
    contacts(requests, placements) {
      return requests.map((q): Contact => {
        try {
          const world = layout(placements);
          return { feet: Array.isArray(q) ? world.contact(q).feet : world.arrival(q) };
        } catch (error) {
          if (error instanceof Failure)
            return { reason: error.message as Extract<Contact, { reason: string }>['reason'] };
          throw error;
        }
      });
    },
    rideEndpoints(ids) {
      return ids.map((id) => rideEndpoints(layout(), id));
    },
    advance: (requests) => requests.map((request) => execute(layout, request, profile, false)),
    execute: (requests) => requests.map((request) => execute(layout, request, profile, true)),
  };
}
