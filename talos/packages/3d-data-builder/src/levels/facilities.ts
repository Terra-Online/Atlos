import { levelInteractiveFromValue } from '3d-data-builder/formats/endfield/level-interactives';
import type { LevelPartition } from '3d-data-builder/formats/endfield/level-partition';
import { type LevelSpline } from '3d-data-builder/formats/endfield/level-splines';
import { isMemoryPackObject } from '3d-data-builder/formats/endfield/memory-pack';
import { isObject } from '3d-data-builder/formats/unity/values';
import { traversalDevice } from '3d-data-builder/game/traversal-devices';
import { mergeWater } from '3d-data-builder/game/water/water-volumes';

import type { Source } from './source.ts';

// Preserve placement order, including repeated references. Splines are scoped to
// the owning level and can be referenced by a different file in that level.
export async function facilities(
  input: Source,
  scene: string,
  partition: LevelPartition | undefined,
) {
  const table = await input.templates();
  const levels = [...input.levels.values()].filter((l) => l.mapId === scene);
  if (!levels.length) throw Error('unknown scene ' + scene);
  const templates = new Map<string, unknown>();
  const files = await input.references(levels, 'missing level path', async (level, path, file) => {
    const { rows, spawned: auto } = file.devices();
    const devices = [],
      placements = [];
    const spawned = new Set<string>();
    for (const id of auto) {
      if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) {
        throw new Error('invalid automatic spawn reference');
      }
      spawned.add(id);
    }
    for (const row of rows) {
      const device = traversalDevice(row, level.id);
      if (
        !isMemoryPackObject(row) ||
        typeof row.levelLogicId !== 'string' ||
        !/^[1-9]\d*$/.test(row.levelLogicId)
      )
        throw Error('invalid moving support identity');
      placements.push({
        row: levelInteractiveFromValue(row, BigInt(row.levelLogicId)),
        source: path,
      });
      if (!device) {
        continue;
      }
      devices.push({ ...device, source: path, autoSpawned: spawned.has(device.id) });

      if (!templates.has(device.template)) {
        const templatePath = table.path(device.template);
        if (!templatePath) {
          throw new Error(`missing device template ${device.template}`);
        }
        const template = await table.load(templatePath);

        if (!isObject(template) || !Array.isArray(template.componentList)) {
          throw new Error('invalid device template');
        }
        const components = [];
        for (const component of template.componentList) {
          if (isObject(component) && Array.isArray(component.propertyList)) {
            components.push({ type: component.$type, properties: component.propertyList });
          }
        }
        templates.set(device.template, {
          source: templatePath,
          config: template.configProperties,
          saved: template.saveProperties,
          temporary: template.tempProperties,
          variants: template.templateVariant,
          components,
        });
      }
    }
    const tag = partition?.levels.find((item) => item.id === level.id)?.tag ?? 0;
    return {
      level,
      devices,
      placements,
      splines: file.splines(),
      auto: auto.length,
      water: file.water(level.id, tag, path),
    };
  });
  return () => {
    const grouped = levels.map(({ id, idNum }) => ({
      id,
      idNum,
      rows: [] as (typeof files)[number]['placements'],
      splines: new Map<number, LevelSpline>(),
    }));
    const byId = new Map(grouped.map((l) => [l.id, l]));
    for (const file of files) {
      const level = byId.get(file.level.id)!;
      level.rows.push(...file.placements);
      for (const curve of file.splines) level.splines.set(curve.id, curve);
    }
    // The scan may follow a directory request. Emit templates in first placement order.
    const devices = files.flatMap((file) => file.devices);
    const ordered = new Map<string, unknown>();
    for (const { template } of devices) ordered.set(template, templates.get(template));
    return {
      levels: grouped,
      water: mergeWater(files.map((f) => f.water)),
      files: files.length,
      autoSpawnedReferences: files.reduce((sum, file) => sum + file.auto, 0),
      devices,
      templates: ordered,
    };
  };
}
export type Facilities = ReturnType<Awaited<ReturnType<typeof facilities>>>;
