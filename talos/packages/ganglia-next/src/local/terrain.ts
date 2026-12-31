import type { Surface } from '@opendfieldmap/ganglia-data';
import { createGoalProjector, findGoalHit } from '@opendfieldmap/ganglia-data/model';
import { distance, vector } from '@opendfieldmap/ganglia-data/model/placement';

import type { Action, Motion, PhysicalInput, Plan, RouteQuery, Vec3 } from '#@/src/kernel/index.ts';

export type Placement = NonNullable<Plan['placements']>;
const cell = (p: Vec3, size: number) => p.map((x) => Math.floor(x / size)).join(',');
const horizontal = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const feetOf = (points: Vec3[], motion: Motion, layout: Placement) =>
  motion.contacts(points, layout).flatMap((c) => ('feet' in c ? [c.feet] : []));
const idle = { dash: false, sprint: false };
const inRange = (
  p: Vec3,
  goal: NonNullable<NonNullable<PhysicalInput['devices']>['devices'][number]['goal']>,
) => !!findGoalHit([p, p], goal.position, goal.interaction);

export function goalSites(input: PhysicalInput, query: RouteQuery) {
  const { interaction, goal } = query;
  const radius = (interaction?.radius ?? 0) + input.ground.options.profile.radius + 1;
  const nearby = input.ground.surfaces.filter(
    (s) =>
      s.vertices.some((p) => horizontal(p, goal) < radius * 2) ||
      [0, 2].every(
        (i) =>
          s.vertices.some((p) => p[i] >= goal[i] - radius) &&
          s.vertices.some((p) => p[i] <= goal[i] + radius),
      ),
  );
  const projector = createGoalProjector(nearby);
  const sites = projector(
    goal,
    interaction ? { interaction } : { maxVertical: input.ground.options.maxVertical },
  );
  return [goal, ...sites.slice(0, 12).map((s) => s.position)];
}

export function layoutIdeas(input: PhysicalInput, query: RouteQuery, allowed?: string[]) {
  const boxes = (input.devices?.followingSupports ?? []).filter(
    (b) =>
      b.geometryKind === 'box' &&
      (!allowed || allowed.includes(b.id)) &&
      distance(query.goal, b.spawn) <= b.maxDistance + 8,
  );
  if (!boxes.length) return [];
  const proposals: Placement[] = [];
  const box = boxes[0];
  const floors = input.ground.surfaces
    .flatMap((s) => s.vertices)
    .filter((p) => horizontal(p, query.goal) <= 6);
  floors.sort((a, b) => horizontal(a, query.goal) - horizontal(b, query.goal));
  const base = (b: typeof box) => Math.min(...b.bodies.flat().map((p) => p[1])) - b.spawn[1];
  const used = new Set<string>();
  for (const floor of floors) {
    const id = cell(floor, 1);
    if (used.has(id) || floor[1] > query.goal[1]) continue;
    used.add(id);
    const layout: Placement = [];
    for (const b of boxes.slice(0, 3)) {
      const position: Vec3 = [floor[0] + layout.length * 1.6, floor[1] - base(b), floor[2]];
      if (distance(position, b.spawn) <= b.maxDistance) layout.push({ device: b.id, position });
    }
    if (layout.length) proposals.push(layout);
    if (proposals.length === 2) break;
  }
  return proposals;
}

/** Suggested contacts only. Neither sharing a grid cell nor being adjacent
 * in the navigation mesh establishes a physical transition. */
export async function makeGraph(
  input: PhysicalInput,
  query: RouteQuery,
  checkpoint: () => Promise<void>,
) {
  const buckets = new Map<string, Vec3[]>();
  const seen = new Set<string>();
  const add = (p: Vec3) => {
    const key = cell(p, 1.6);
    if (seen.has(key)) return;
    seen.add(key);
    const bin = Math.floor(p[0] / 8) + ',' + Math.floor(p[2] / 8);
    let list = buckets.get(bin);
    if (!list) {
      list = [];
      buckets.set(bin, list);
    }
    list.push(p);
  };
  let count = 0;
  for (const { vertices } of input.ground.surfaces) {
    if (++count % 4096 === 0) await checkpoint();
    if (!vertices.length) continue;
    const center = vector((k) => vertices.reduce((a, b) => a + b[k], 0) / vertices.length);
    add(center);
    for (const v of vertices)
      if (distance(center, v) > 2) add(vector((k) => 0.85 * v[k] + 0.15 * center[k]));
  }
  const supports: Surface[] = (input.devices?.movingSupports ?? []).flatMap((d) => d.surfaces);
  for (const { vertices } of supports)
    if (vertices.length)
      add(vector((k) => vertices.reduce((a, b) => a + b[k], 0) / vertices.length));
  const goal = query.goal;
  return {
    nodes: seen.size,
    neighbours(from: Vec3) {
      const pending: { p: Vec3; priority: number }[] = [];
      const x = Math.floor(from[0] / 8),
        z = Math.floor(from[2] / 8);
      for (let i = x - 2; i <= x + 2; i++)
        for (let j = z - 2; j <= z + 2; j++)
          for (const p of buckets.get(i + ',' + j) ?? []) {
            const d = distance(p, from);
            if (
              d < 0.35 ||
              p[1] - from[1] > input.movement.model.maxJumpHeight + 1 ||
              horizontal(p, from) > 14
            )
              continue;
            pending.push({ p, priority: distance(p, goal) + 0.55 * d });
          }
      pending.sort((a, b) => a.priority - b.priority);
      const retained = new Map<string, Vec3>();
      for (const { p } of pending) {
        const angle = Math.round((Math.atan2(p[0] - from[0], p[2] - from[2]) * 4) / Math.PI);
        const key = [angle, horizontal(from, p) < 4, p[1] < from[1] - 1].join('/');
        if (!retained.has(key)) retained.set(key, p);
        if (retained.size >= 12) break;
      }
      return [...retained.values()];
    },
  };
}

export function ports(input: PhysicalInput, motion: Motion, query: RouteQuery, layout: Placement) {
  const facts = input.devices;
  const devices = new Map(facts?.devices.filter((d) => d.resolved).map((d) => [d.id, d]));
  const transfers: { id: string; from: Vec3; to: Vec3 }[] = [];
  const extent = input.ground.build?.bounds;
  const local = (p: Vec3) =>
    !extent || [0, 1].every((i) => p[2 * i] >= extent.min[i] - 1 && p[2 * i] <= extent.max[i] + 1);
  const ids: string[] = [];
  for (const d of facts?.movingSupports ?? [])
    for (const [i, edge] of d.transfers.entries()) {
      if (!local(edge.from) && !local(edge.to)) continue;
      const id = 'moving-ride/' + d.id + '/' + i;
      for (const lane of d.circular ? ['/lane2', '/lane0', '/lane4'] : [''])
        ids.push(id + lane, id + lane + '/reverse');
    }
  if (ids.length)
    motion.rideEndpoints(ids).forEach((points, i) => {
      if (points) transfers.push({ id: ids[i], from: points[0], to: points[1] });
    });
  const triggers = [...devices.values()].filter((d) => d.goal && local(d.goal.position));
  const points = (d: (typeof triggers)[number]) => [
    ...(d.goal ? [d.goal.position] : []),
    ...d.seeds.slice(0, 3),
    d.position,
  ];
  return (from: Vec3) => {
    const actions: Action[] = [],
      approach: Vec3[] = [];
    for (const t of transfers) {
      const d = distance(from, t.from);
      if (d <= 1e-6) actions.push({ mode: 'ride', connection: t.id, to: t.to, ...idle });
      else if (d <= 10) approach.push(t.from);
    }
    for (const d of triggers) {
      if (!d.goal) continue;
      if (!inRange(from, d.goal)) {
        if (distance(d.goal.position, from) <= 12) approach.push(...points(d));
        continue;
      }
      if (d.kind === 'launch') {
        const aim = d.aim;
        const targets =
          d.fixedLaunch && Array.isArray(aim) && aim.length === 3 && aim.every(Number.isFinite)
            ? [vector((i) => aim[i])]
            : d.freeLaunch
              ? [query.goal]
              : [];
        for (const to of [...feetOf(targets, motion, layout), ...targets])
          actions.push({ mode: 'launch', connection: 'launch/' + d.id, to, ...idle });
      }
      for (const { bottom, top } of facts?.ropes ?? []) {
        const end = devices.get(top);
        if (bottom !== d.id || !end) continue;
        for (const to of feetOf(points(end), motion, layout))
          actions.push({ mode: 'rope', connection: 'rope/' + bottom + '/' + top, to, ...idle });
      }
    }
    approach.sort((a, b) => distance(a, from) - distance(b, from));
    return { actions, approach: approach.slice(0, 6) };
  };
}
