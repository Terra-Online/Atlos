import { physicalTileSpan } from '@opendfieldmap/ganglia-data/model/coverage';
import { z } from 'zod';

import { deviceFacts } from '#@/src/data/window.ts';
import { openWorld } from '#@/src/data/world.ts';
import type { Vec3, PhysicalInput } from '#@/src/kernel/types.ts';
import type { Preparation } from '#@/src/solver.ts';

export function longActions(facts: PhysicalInput['devices']) {
  const pairs: [Vec3, Vec3][] = [];
  if (!facts) return pairs;
  const add = (a: Vec3, b: Vec3) => {
    if (Math.hypot(a[0] - b[0], a[2] - b[2]) + 3 > physicalTileSpan) pairs.push([a, b]);
  };
  const point = z.tuple([z.number(), z.number(), z.number()]);
  const devices = new Map(facts.devices.map((d) => [d.id, d.position]));
  for (const d of facts.devices)
    if (d.resolved && d.fixedLaunch && d.aim) add(d.position, point.parse(d.aim));
  for (const { bottom, top } of facts.ropes) {
    const a = devices.get(bottom),
      b = devices.get(top);
    if (a && b) add(a, b);
  }
  for (const m of facts.movingSupports ?? []) for (const { from, to } of m.transfers) add(from, to);
  return pairs;
}

export async function openMap(config: Preparation) {
  const world = await openWorld(config.map);
  try {
    if (world.span !== physicalTileSpan) throw new Error('Incompatible district grid');
    const devices = await deviceFacts(world);
    return { ...world, ...config.catalog, devices, crossings: longActions(devices) };
  } catch (error) {
    await world.close();
    throw error;
  }
}
