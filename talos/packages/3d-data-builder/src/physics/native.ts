import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { Surface, Vec3 } from '3d-data-builder/ganglia/geometry';
import type { Field } from '3d-data-builder/ganglia/terrain/build';
import { recastConfigDefaults, type RecastContourSet } from '@recast-navigation/core';

// The same Recast revision as @recast-navigation/wasm 0.44.0. Compiling once
// per scene in staging keeps host-specific binaries out of published packs.
export async function compileTerrain(staging: string) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const headers = resolve(dirname(process.execPath), '../include/node');
  const root = resolve(import.meta.dirname, '../..');
  const src = join(root, 'native');
  const recast = join(root, 'node_modules/recastnavigation/Recast');
  if (!existsSync(join(headers, 'node_api.h')) || !existsSync(recast)) return;
  const output = join(staging, 'terrain.node');
  const sources = join(recast, 'Source');
  const files = (await readdir(sources)).filter(
    (f) => f.endsWith('.cpp') && f !== 'RecastLayers.cpp',
  );
  try {
    await promisify(execFile)(process.env.CXX || 'c++', [
      '-std=c++17',
      '-O3',
      '-DNDEBUG',
      '-ffp-contract=off',
      '-fwrapv',
      '-fno-math-errno',
      ...(process.platform === 'darwin'
        ? ['-bundle', '-undefined', 'dynamic_lookup']
        : ['-fPIC', '-shared']),
      '-I',
      headers,
      '-I',
      join(recast, 'Include'),
      '-I',
      src,
      join(src, 'terrain.cpp'),
      ...files.map((f) => join(sources, f)),
      '-o',
      output,
    ]);
    // The staging volume can allow writes but prohibit executable mappings.
    // Probe loading here so all workers take the same fallback in that case.
    createRequire(import.meta.url)(output);
    return output;
  } catch (error) {
    console.error(
      'Native terrain unavailable, using WASM.',
      error instanceof Error ? error.message : error,
    );
  }
}

function contourData(contours: RecastContourSet) {
  const words = [contours.nconts()];
  for (let i = 0; i < words[0]; i++) {
    const c = contours.conts(i);
    const count = c.nverts();
    words.push(c.reg(), c.area(), count);
    for (let j = 0; j < count * 4; j++) words.push(c.verts(j));
  }
  return Int32Array.from(words);
}

export function nativeField(file: string): Field {
  const bake: (
    vertices: Float32Array,
    params: Float32Array,
    areas?: Uint8Array,
    contours?: Int32Array,
  ) => Float32Array | null = createRequire(import.meta.url)(file);
  return (positions, [min, max], cfg, areas, contours) => {
    const points = Float32Array.from(positions);
    const params = new Float32Array([
      ...min,
      ...max,
      cfg.cs,
      cfg.ch,
      cfg.walkableSlopeAngle,
      cfg.walkableHeight,
      cfg.walkableRadius,
      cfg.walkableClimb,
      cfg.maxSimplificationError,
      recastConfigDefaults.maxEdgeLen,
      recastConfigDefaults.maxVertsPerPoly,
    ]);
    const tags = areas ? Uint8Array.from(areas) : undefined;
    const raw = contours
      ? bake(points, params, tags, contourData(contours))
      : bake(points, params, tags);
    if (raw === null) return null;
    const point = (i: number): Vec3 => [raw[i], raw[i + 1], raw[i + 2]];
    const surfaces: Surface[] = [];
    for (let i = 0; i < raw.length; i += 9) {
      surfaces.push({
        id: String(surfaces.length),
        vertices: [point(i), point(i + 3), point(i + 6)],
      });
    }
    return surfaces;
  };
}
