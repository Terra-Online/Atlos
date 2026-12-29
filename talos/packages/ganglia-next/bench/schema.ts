import { z } from 'zod';

export const vec3 = z.tuple([z.number(), z.number(), z.number()]);

export const routeQuerySchema = z.strictObject({
  starts: z.array(
    z.strictObject({
      id: z.string().min(1),
      position: vec3,
      groundRange: z
        .tuple([z.number(), z.number()])
        .refine(([min, max]) => min <= max)
        .optional(),
      cost: z.number().nonnegative(),
      state: z.enum(['available', 'locked', 'unknown']),
    }),
  ),
  goal: vec3,
  interaction: z
    .strictObject({
      radius: z.number().nonnegative(),
      maxVertical: z.number().optional(),
      facing: vec3.optional(),
      halfAngle: z.number().optional(),
      airborne: z.boolean().optional(),
    })
    .optional(),
  initial: z
    .strictObject({
      energy: z.number().nonnegative().optional(),
      velocity: vec3.optional(),
      boost: z.strictObject({ id: z.string().min(1), remaining: z.number().positive() }).optional(),
    })
    .optional(),
});

const text = z.string().min(1);
const pair = z.tuple([z.number(), z.number()]);
const base = { from: vec3.optional(), to: vec3, sprint: z.boolean(), dash: z.boolean() };
const air = { ...base, takeoff: z.enum(['run', 'sprint']).optional(), boost: text.optional() };
const action = z.discriminatedUnion('mode', [
  z.strictObject({ ...base, mode: z.literal('walk') }),
  z.strictObject({ ...base, mode: z.enum(['rope', 'ride', 'launch']), connection: text }),
  z.strictObject({
    ...air,
    mode: z.enum(['jump', 'drop']),
    control: z
      .union([
        z.strictObject({ horizontalSplit: z.number() }),
        z.strictObject({ horizontalWaypoint: pair }),
      ])
      .optional(),
  }),
  z.strictObject({
    ...air,
    mode: z.literal('run-off'),
    control: z
      .strictObject({
        exit: pair,
        speedFraction: z.number(),
        terminal: z.enum(['average', 'balanced', 'fast']),
      })
      .optional(),
  }),
]);
export const planSchema = z.strictObject({
  start: text,
  actions: z.array(action),
  placements: z.array(z.strictObject({ device: text, position: vec3 })).optional(),
});
