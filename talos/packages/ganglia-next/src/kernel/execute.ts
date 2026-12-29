import { createLocomotionRules, findGoalHit } from '@opendfieldmap/ganglia/model';

import { Failure, reject } from '#@/src/kernel/failure.ts';
import { terrain, type Terrain } from '#@/src/kernel/ground.ts';
import type {
  Contact,
  Execution,
  Motion,
  PhysicalInput,
  Request,
  RouteQuery,
  Segment,
  Vec3,
  Checkpoint,
} from '#@/src/kernel/types.ts';

import { distance } from '../../../ganglia/src/model/placement.ts';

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
    const p = hit.position;
    const feet = world.standing(p);
    if (!feet || distance(feet, p) > 1e-6) return;
    if (goal(query, p)) return p;
    // Roundoff at the boundary may put the computed point just outside.
    const f = Math.min(1, hit.fraction + 1e-10);
    const inside: Vec3 = [
      a[0] + (b[0] - a[0]) * f,
      a[1] + (b[1] - a[1]) * f,
      a[2] + (b[2] - a[2]) * f,
    ];
    if (goal(query, inside)) return inside;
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

function execute(world: Terrain, { query, plan }: Request): Execution {
  let index = 0;
  try {
    const starts = query.starts.filter((s) => s.id === plan.start);
    if (starts.length !== 1) reject('start');
    const start = starts[0];
    if (plan.placements?.length) throw new Failure('placement', 'unsupported');
    const arrival = { ...start, position: world.arrival(start) };
    let p = arrival.position;
    if (plan.actions.length && goal(query, p)) reject('after-goal');
    const rules = createLocomotionRules(world.input.locomotion);
    let state = rules.initial(),
      elapsed = 0;
    const segments: Segment[] = [],
      steps: Checkpoint[] = [];
    for (const [i, action] of plan.actions.entries()) {
      index = i;
      if (action.from && distance(p, action.from) > 1e-6) {
        const feet = world.standing(action.from);
        if (!feet || distance(feet, action.from) > 0.025 || distance(feet, p) > 1e-6)
          reject('seam');
      }
      if (action.mode !== 'walk') throw new Failure('motion', 'unsupported');
      const segment = walk(world, query, p, action.to);
      const scheduled =
        rules.advance([segment], state, { allowSprint: action.sprint, allowDash: action.dash }) ??
        reject('gait');
      segments.push(...scheduled.segments);
      state = scheduled.state;
      elapsed += scheduled.duration;
      p = segment.points.at(-1)!;
      steps.push({
        position: p,
        elapsed,
        state: { dashCount: 0, dashCooldown: 0, dashRemaining: 0, ...state },
        contact: 'ground',
        consumed: [],
        remaining: 0,
      });
      if (i + 1 < plan.actions.length && goal(query, p)) reject('after-goal');
    }
    if (query.interaction) {
      if (!goal(query, p)) reject('goal');
    } else {
      let end: Vec3;
      try {
        end = world.project(query.goal);
      } catch (e) {
        if (e instanceof Failure) return { status: 'rejected', reason: 'goal', index };
        throw e;
      }
      if (distance(p, end) > 1e-6) reject('goal');
    }
    return {
      status: 'valid',
      arrival,
      placements: [],
      boosts: [],
      supportBoxes: [],
      cost: start.cost + elapsed,
      steps,
      segments,
    };
  } catch (error) {
    if (error instanceof Failure) return error.verdict(index);
    throw error;
  }
}

export function prepareTypeScript(input: PhysicalInput): Motion {
  const world = terrain(input);
  return {
    contacts(requests) {
      return requests.map((q): Contact => {
        try {
          return { feet: Array.isArray(q) ? world.contact(q).feet : world.arrival(q) };
        } catch (error) {
          if (error instanceof Failure)
            return { reason: error.message as Extract<Contact, { reason: string }>['reason'] };
          throw error;
        }
      });
    },
    rideEndpoints(ids) {
      return ids.map(() => null);
    },
    execute: (requests) => requests.map((request) => execute(world, request)),
  };
}
