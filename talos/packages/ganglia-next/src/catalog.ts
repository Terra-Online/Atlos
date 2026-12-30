import { isDeepStrictEqual } from 'node:util';

import { findGoalHit } from '@opendfieldmap/ganglia/model';
import type { Source } from '@opendfieldmap/ganglia/scene-pack';
import { z } from 'zod';

import type { GroundArrival } from '#@/src/kernel/types.ts';
import { routeQuerySchema } from '#@/src/schema.ts';

import { distance } from '../../ganglia/src/model/placement.ts';

const text = z.string().min(1);
const templates = new Set([
  'int_collection_coin',
  'int_collection_common',
  'int_collection_trstar',
  'int_trchest_common',
]);
const template = z.object({ baseTemplate: text });
export const sourceSchema = z.object({ buildGuid: text, contentHash: text });
const ruleSource = sourceSchema.extend({ path: text });
const position = routeQuerySchema.shape.goal;
const anchor = z.object({
  id: text,
  level: text,
  scene: text,
  kind: text,
  position,
  requiresGroundProjection: z.boolean().optional(),
  groundRange: z.tuple([z.number(), z.number()]).optional(),
});
export const arrivalCatalog = z.array(anchor);

export function validateArrivals(scene: string, anchors: z.infer<typeof arrivalCatalog>) {
  if (!anchors.some((a) => a.kind === 'teleport')) throw new Error(`No teleports for ${scene}`);
  if (new Set(anchors.map((a) => a.id)).size !== anchors.length)
    throw new Error(`Duplicate arrival in ${scene}`);
  for (const point of anchors) {
    if (point.scene !== scene || (point.kind !== 'base' && point.kind !== 'teleport'))
      throw new Error(`Invalid arrival for ${scene}`);
    const range = point.groundRange;
    if ((point.requiresGroundProjection && !range) || (range && range[0] > range[1]))
      throw new Error(`Missing or invalid ground range for ${point.id}`);
  }
}
const motion = z.object({
  model: z.literal('source-coin-spline-v1'),
  source: ruleSource,
  activation: z.enum(['loaded-entity-tick', 'unresolved']),
  splineId: z.int().positive(),
  placedPosition: position,
  startPosition: position,
  closed: z.boolean(),
  repeatFrom: z.int().nonnegative().nullable(),
  nearbyWaitRadius: z.number().nonnegative(),
  camouflaged: z.boolean(),
  timeLimited: z.boolean(),
  countdownDuration: z.number().nullable(),
  segments: z
    .array(
      z.object({
        curve: z.tuple([position, position, position, position]),
        speed: z.number().positive(),
        waitSeconds: z.number().nonnegative(),
        requiresNearby: z.boolean(),
        smoothSpeed: z.boolean(),
      }),
    )
    .min(1),
});
const placement = template.extend({
  id: text,
  level: text,
  template: text,
  position,
  source: text,
  templatePath: text.nullable(),
  rules: z.object({ source: ruleSource }).nullable(),
  navigationMotion: motion.optional(),
  navigationMotionUnresolved: text.optional(),
  navigationUnresolved: z.array(text),
  navigationGoal: z
    .object({
      source: ruleSource,
      model: z.literal('normal-trigger-probe-v1'),
      position,
      interaction: routeQuerySchema.shape.interaction.unwrap(),
    })
    .nullable(),
});

export const targetId = (scene: string, level: string, id: string) => `${scene}/${level}/${id}`;

export function gameplayCatalog(
  scene: string,
  source: Source,
  interactions: unknown,
  travel: unknown,
) {
  const travelData = z.object({ source: sourceSchema, points: arrivalCatalog }).parse(travel);
  const data = z
    .object({ scene: text, source: sourceSchema, points: z.array(z.unknown()) })
    .parse(interactions);
  if (
    data.scene !== scene ||
    !isDeepStrictEqual(data.source, source) ||
    !isDeepStrictEqual(travelData.source, source)
  )
    throw new Error(`Gameplay scene or source mismatch for ${scene}`);
  const anchors = travelData.points.filter(
    (point) => point.scene === scene && (point.kind === 'teleport' || point.kind === 'base'),
  );
  validateArrivals(scene, anchors);
  const seen = new Map<string, z.infer<typeof placement>>();
  const excluded = new Map<string, number>();
  const exclude = (reason: string) => excluded.set(reason, (excluded.get(reason) ?? 0) + 1);
  const targets = [];
  const moving = [];
  for (const raw of data.points) {
    if (!templates.has(template.parse(raw).baseTemplate)) {
      exclude('other-template');
      continue;
    }
    const point = placement.parse(raw);
    const id = targetId(scene, point.level, point.id);
    const previous = seen.get(id);
    if (previous) {
      if (!isDeepStrictEqual(previous, point)) throw new Error(`Conflicting placements for ${id}`);
      exclude('duplicate');
      continue;
    }
    seen.set(id, point);
    if (point.navigationMotionUnresolved) {
      exclude('unresolved-motion');
      continue;
    }
    if (!point.navigationGoal || point.navigationUnresolved.length) {
      exclude(point.navigationUnresolved.join('+') || 'missing-goal');
      continue;
    }
    if (
      !point.rules ||
      !isDeepStrictEqual(point.rules.source, point.navigationGoal.source) ||
      !isDeepStrictEqual(point.rules.source, { ...source, path: point.templatePath })
    )
      throw new Error(`Interaction source mismatch for ${point.id}`);
    // The exporter already transforms the probe into foot coordinates. World
    // allows coins to finish in flight at the first contact with that volume.
    const { position: goal } = point.navigationGoal;
    const interaction = { ...point.navigationGoal.interaction };
    findGoalHit([goal, goal], goal, interaction);
    if (point.template.startsWith('int_collection_coin')) interaction.airborne = true;
    const target = { id, level: point.level, baseTemplate: point.baseTemplate, goal, interaction };
    const trajectory = point.navigationMotion;
    if (!trajectory) {
      targets.push(target);
      continue;
    }
    // A placed actor can be offset from its first knot. Keep the activation
    // and source trajectory separate from static requests, even for loops.
    if (!isDeepStrictEqual(trajectory.source, { ...source, path: point.source }))
      throw new Error(`Motion source mismatch for ${id}`);
    if (
      distance(trajectory.placedPosition, point.position) > 1e-3 ||
      distance(trajectory.startPosition, trajectory.segments[0].curve[0]) > 1e-6 ||
      (trajectory.repeatFrom !== null && trajectory.repeatFrom >= trajectory.segments.length)
    )
      throw new Error(`Invalid motion binding for ${id}`);
    moving.push({ ...target, motion: trajectory });
  }
  return {
    catalog: { scene, source, anchors, targets, moving },
    excluded: Object.fromEntries(excluded),
  };
}

export type Catalog = ReturnType<typeof gameplayCatalog>['catalog'];

export function collectionQuery(
  catalog: Catalog,
  { goal, interaction }: Pick<Catalog['targets'][number], 'goal' | 'interaction'>,
  available = (a: Catalog['anchors'][number]) => a.kind === 'teleport',
) {
  const ordered = catalog.anchors.toSorted(
    (a, b) =>
      distance(a.position, goal) - distance(b.position, goal) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  // Solvers may normalize their query in place. Keep the catalog immutable.
  return structuredClone({
    starts: ordered.map((a): GroundArrival => ({
      id: a.id,
      position: a.position,
      cost: 0,
      state: available(a) ? 'available' : 'locked',
      ...(a.requiresGroundProjection ? { groundRange: a.groundRange } : {}),
    })),
    goal,
    interaction,
  });
}
