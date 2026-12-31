import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { distance } from '@opendfieldmap/ganglia-data/model/placement';

import type { Environment } from '#@/bench/experiment.ts';
import { save } from '#@/bench/io.ts';
import type { Candidate } from '#@/bench/reference.ts';
import { components, type Graph } from '#@/bench/research/connectivity.ts';
import { near } from '#@/bench/research/sample.ts';
import type { Task } from '#@/bench/tasks/types.ts';
import { chordTiles } from '#@/src/data/window.ts';
import { WindowLimit } from '#@/src/data/world.ts';
import type { Vec3, PhysicalInput } from '#@/src/kernel/types.ts';

function geometry(p: PhysicalInput, center: Vec3, r: number) {
  const min: Vec3 = [center[0] - r, center[1] - r, center[2] - r];
  const max: Vec3 = [center[0] + r, center[1] + r, center[2] + r];
  const { indices, positions } = p.collision;
  const triangles: Vec3[][] = [];
  const point = (i: number): Vec3 => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
  const overlaps = (face: Vec3[]) =>
    min.every((x, i) => face.some((a) => a[i] >= x) && face.some((a) => a[i] <= max[i]));
  for (let j = 0; j < indices.length; j += 3) {
    const face = [point(indices[j]), point(indices[j + 1]), point(indices[j + 2])];
    if (overlaps(face)) triangles.push(face);
  }
  const objects: unknown[] = [];
  // Show exposed navigation boundaries only. Interior triangulation would
  // otherwise hide the actual trajectory on dense ramps and stairs.
  const boundary = new Map<string, [Vec3, Vec3] | null>();
  for (const { vertices } of p.ground.surfaces) {
    if (!overlaps(vertices)) continue;
    for (const [i, a] of vertices.entries()) {
      const b = vertices[(i + 1) % vertices.length];
      const key = [a.join(','), b.join(',')].sort().join('/');
      boundary.set(key, boundary.has(key) ? null : [a, b]);
    }
  }
  for (const edge of boundary.values())
    if (edge) objects.push({ kind: 'line', tone: 'path', points: edge });
  for (const d of p.devices?.devices ?? []) {
    if (d.goal && distance(d.goal.position, center) <= r)
      objects.push({ kind: 'label', at: d.goal.position, text: d.kind + ' ' + d.id });
  }
  return { min, max, triangles, objects };
}

/** The existing viewer accepts a compact artifact and annotations. Build
 * these on demand, then discard them after producing the requested view. */
export async function inspect(
  env: Environment,
  task: Task,
  outputs: string[],
  options: {
    candidate?: Candidate;
    graph?: Graph;
    difference?: number;
    radius?: number;
  } = {},
) {
  const { candidate, graph, difference, radius = 9 } = options;
  if (candidate && candidate.key !== env.key(task))
    throw new Error('Different request or world binding');
  if (!(radius > 0 && radius <= 32)) throw new Error('Choose a local radius of at most 32 metres');
  const plan = candidate?.plan;
  const verdict = plan && (await env.judge(task, plan));
  const index = difference ?? (verdict && verdict.status !== 'valid' ? verdict.index : undefined);
  const start = task.query.starts.find((s) => s.id === plan?.start) ?? task.query.starts[0];
  const goal = task.query.goal;
  const action = index === undefined ? undefined : plan?.actions[index];
  const focus =
    verdict?.status === 'rejected' && verdict.reason === 'seam' ? action?.from : action?.to;
  const title =
    task.id +
    ' · ' +
    (verdict?.status === 'valid'
      ? verdict.cost.toFixed(3) + ' game s'
      : verdict
        ? verdict.status + ' / ' + verdict.reason
        : 'no delivered plan');
  const route =
    verdict?.status === 'valid'
      ? { status: 'complete', segments: verdict.segments }
      : { status: 'no-route' };
  const flags = graph && components(graph);
  const centers: Vec3[] = [];
  for (const p of [focus, start.position, goal])
    if (p && !centers.some((c) => distance(c, p) < radius * 0.65)) centers.push(p);
  const views = [],
    notes = [];
  const overview = new Map<string, number[]>();
  for (const { x, z } of env.world.tiles) overview.set(x + ',' + z, [x, z, 0, 0, 0]);
  for (const [p, a, b] of flags?.nodes ?? []) {
    const tile = overview.get(
      Math.floor(p[0] / env.world.span) + ',' + Math.floor(p[2] / env.world.span),
    );
    if (tile) {
      tile[2]++;
      tile[3] += Number(a);
      tile[4] += Number(b);
    }
  }
  for (const p of centers) {
    let layer;
    let warning = '';
    try {
      layer = await env.world.withWindow(near(p, radius), (input) => geometry(input, p, radius));
    } catch (e) {
      if (!(e instanceof WindowLimit)) throw e;
      warning = e.message;
      layer = {
        min: p.map((x) => x - radius),
        max: p.map((x) => x + radius),
        triangles: [],
        objects: [] as unknown[],
      };
    }
    const { objects, ...mesh } = layer;
    for (const { x, z } of chordTiles(p, p, radius, env.world.span)) {
      const s = env.world.span;
      if (!env.world.contains({ x, z }))
        objects.push({
          kind: 'label',
          at: [(x + 0.5) * s, p[1], (z + 0.5) * s],
          text: 'missing source',
          tone: 'barrier',
        });
      const line = (a: Vec3, b: Vec3) =>
        objects.push({ kind: 'line', tone: 'ink', dashed: true, points: [a, b] });
      if (Math.abs(x * s - p[0]) <= radius)
        line(
          [x * s, p[1], Math.max(z * s, p[2] - radius)],
          [x * s, p[1], Math.min((z + 1) * s, p[2] + radius)],
        );
      if (Math.abs(z * s - p[2]) <= radius)
        line(
          [Math.max(x * s, p[0] - radius), p[1], z * s],
          [Math.min((x + 1) * s, p[0] + radius), p[1], z * s],
        );
    }
    objects.push(
      { kind: 'label', at: start.position, text: 'Start · ' + start.id, tone: 'start' },
      { kind: 'label', at: goal, text: 'Goal', tone: 'goal' },
    );
    if (focus)
      objects.push({
        kind: 'label',
        at: focus,
        tone: 'barrier',
        text: (difference !== undefined ? 'Difference ' : 'Rejected ') + 'at action ' + index,
      });
    views.push({ ...mesh, nodes: flags?.nodes ?? [], edges: graph?.edges ?? [] });
    notes.push({
      title,
      detail: [
        warning,
        graph ? 'Graph proposals, directed' : 'No graph layer',
        'Height ' + p[1].toFixed(2) + ' m',
      ]
        .filter(Boolean)
        .join(' · '),
      objects,
    });
  }
  const inspection = { coverage: { span: env.world.span, tiles: [...overview.values()] }, views };
  const artifact = {
    query: { ...task.query, starts: [start] },
    result: { route, diagnostics: { v2: { initialization: { layouts: [{ inspection }] } } } },
  };
  const directory = await mkdtemp(join(tmpdir(), 'ganglia-view-'));
  try {
    const input = join(directory, 'case.json'),
      annotations = join(directory, 'annotations.json');
    await save(input, artifact);
    await save(annotations, {
      title,
      overview: 'Source coverage · ' + env.world.scene,
      views: notes,
    });
    for (const output of outputs) {
      if (!['.html', '.png'].includes(extname(output))) throw new Error('Choose .html or .png');
      await promisify(execFile)(process.execPath, [
        fileURLToPath(import.meta.resolve('@opendfieldmap/ganglia-data/inspect')),
        '--result',
        input,
        '--annotations',
        annotations,
        '--output',
        output,
        '--view',
        '1',
        ...(output.endsWith('.png') ? ['--chrome'] : []),
      ]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return {
    title,
    index,
    views: views.map((v) => ({
      center: v.min.map((x, i) => (x + v.max[i]) / 2),
      triangles: v.triangles.length,
    })),
    components: flags?.count,
  };
}
