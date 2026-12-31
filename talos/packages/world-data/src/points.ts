import type { Point } from '@endfield/noclip-format/oem';

export interface Marker extends Pick<Point, 'id' | 'subregion' | 'region' | 'tier'> {
  boss?: boolean;
  position?: Point['position'];
  coordinates?: { x: number; y: number; z: number };
  location?: { scene: string; level: string };
}

type Convert = (marker: Marker, scene: string, level: string) => Point['position'];

// Establish ownership against the full point population. Filtering first would turn
// an ambiguous outdoor destination into a seemingly unique one.
export function place(
  markers: readonly Marker[],
  entities: readonly Point[],
  scenes: readonly string[],
  convert?: Convert,
) {
  const byId = new Map<string, Point>();
  for (const p of entities) {
    if (byId.has(p.id)) throw Error('Ambiguous entity ' + p.id);
    byId.set(p.id, p);
  }
  const seen = new Set<string>();
  const outdoor = new Map<string, Set<string>>();
  for (const marker of markers) {
    if (seen.has(marker.id)) throw Error('Duplicate marker ' + marker.id);
    seen.add(marker.id);
    if (marker.boss) {
      if (byId.has(marker.id))
        throw Error('Manual destination collides with an entity ' + marker.id);
      continue;
    }
    const point = byId.get(marker.id);
    if (!point) throw Error('Unresolved point ' + marker.id);
    if (point.scene === 'map02')
      outdoor.getOrInsertComputed(marker.subregion, () => new Set<string>()).add(point.level);
  }
  const selected = new Set(scenes);
  const result: Point[] = [];
  for (const marker of markers) {
    const { id, region, subregion, tier, location } = marker;
    let position = marker.position;
    let point = byId.get(id);
    if (marker.boss) {
      const candidates = outdoor.get(subregion);
      if (!candidates || candidates.size !== 1)
        throw Error('Ambiguous outdoor level for ' + subregion);
      const level = [...candidates][0];
      if (marker.coordinates) position = convert?.(marker, 'map02', level);
      if (!position) throw Error('Missing converted position for ' + id);
      point = {
        id,
        region,
        subregion,
        tier,
        position,
        scene: 'map02',
        level,
        condition: null,
        locks: [],
        drivers: [],
        unknown: [],
        presets: [{ id: 'default', label: 'Viewer defaults', picks: {}, satisfies: true }],
        source: {
          path: 'src/data/marker/data/' + subregion + '.json',
          kind: 'marker',
          createState: null,
        },
      };
    }
    if (!point) throw Error('Unresolved point ' + id);
    if (!marker.boss && marker.coordinates) {
      if (!convert) throw Error('Missing coordinate conversion for ' + id);
      position = convert(marker, point.scene, point.level);
    }
    if (location && (location.scene !== point.scene || location.level !== point.level))
      throw Error('Wrong scene or level for corrected marker ' + id);
    if (position && (position.length !== 3 || !position.every(Number.isFinite)))
      throw Error('Invalid position for ' + id);
    if (selected.has(point.scene))
      result.push({ ...point, region, subregion, tier, position: position ?? point.position });
  }
  return result;
}
