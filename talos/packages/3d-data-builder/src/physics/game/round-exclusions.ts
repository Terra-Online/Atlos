import { isObject } from '3d-data-builder/formats/unity/values';
import type { Vec3, Wall } from '3d-data-builder/ganglia';

const vector = (value: unknown): value is Vec3 =>
  Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);

/**
 * @param walls exclusions from matching ground and request inputs
 * @param coverage collision coverage from the same scene, selection and build
 * @returns exclusions with known sphere envelopes restored, without mutating cached input data
 * @throws for malformed envelope metadata matching an exclusion
 */
export const roundExclusions = (walls: Wall[], coverage: unknown): Wall[] => {
  if (!isObject(coverage) || !Array.isArray(coverage.approximations)) {
    return walls;
  }
  const envelopes = new Map<string, Record<string, unknown>>();
  for (const entry of coverage.approximations) {
    if (
      isObject(entry) &&
      (entry.kind === 'capsule-axis-envelope' || entry.kind === 'circumscribed-sphere') &&
      typeof entry.id === 'number' &&
      typeof entry.component === 'number' &&
      typeof entry.index === 'number'
    ) {
      const id = [entry.kind, entry.id, entry.component, entry.index].join('/');
      if (envelopes.has(id)) {
        throw new Error('duplicate round exclusion metadata');
      }
      envelopes.set(id, entry);
    }
  }
  return walls.map((wall) => {
    const envelope =
      'id' in wall && typeof wall.id === 'string' ? envelopes.get(wall.id) : undefined;
    if (!envelope || wall.sphere) {
      return wall;
    }
    const { bounds, outerRadius, padding } = envelope;
    if (
      !isObject(bounds) ||
      !vector(bounds.min) ||
      !vector(bounds.max) ||
      typeof outerRadius !== 'number' ||
      !Number.isFinite(outerRadius) ||
      outerRadius <= 0 ||
      typeof padding !== 'number' ||
      !Number.isFinite(padding) ||
      padding < 0
    ) {
      throw new Error('invalid round exclusion metadata');
    }
    const { min, max } = bounds;
    if (min.some((value, axis) => value > max[axis])) {
      throw new Error('invalid round exclusion metadata');
    }
    // The tessellation is centrally symmetric. Its enclosing sphere preserves the
    // conservative collision shape without filling empty corners of its bounds.
    const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    return { ...wall, sphere: { center, radius: outerRadius + padding } };
  });
};
