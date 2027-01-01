import { isObject } from '3d-data-builder/formats/unity/values';

import { isVector } from './facts.ts';
import type { Source } from './source.ts';

async function teleports(input: Source) {
  const { levels, reader } = input;
  const data = reader.decode(
    await input.read(
      'Data/Json/GameplayConfig/MapTeleportValidationDataTable.json',
      'missing map teleport data',
    ),
    'Beyond_Gameplay_TeleportValidationDataTableForMemoryPack',
  );
  if (!isObject(data) || !Array.isArray(data.teleportValidationDatas)) {
    throw new Error('invalid teleport table');
  }

  const points = [],
    unmapped = [];
  for (const entry of data.teleportValidationDatas) {
    if (!Array.isArray(entry) || entry.length !== 2 || !isObject(entry[1])) {
      throw new Error('invalid teleport entry');
    }
    const row = entry[1];
    if (
      row.teleportReason !== 2 ||
      typeof row.id !== 'string' ||
      !row.id.startsWith('TpForMap_ent_')
    ) {
      continue;
    }
    const position: unknown = row.position;
    if (typeof row.sceneId !== 'string' || !isVector(position)) {
      throw new Error('invalid teleport position');
    }
    const level = levels.get(row.sceneId);
    if (!level) {
      unmapped.push({ id: row.id, level: row.sceneId });
      continue;
    }
    points.push({
      id: row.id,
      kind: 'teleport',
      level: level.id,
      scene: level.mapId,
      position,
      availability: 'unknown',
    });
  }

  return { points, unmapped };
}

export async function travel(input: Source) {
  const { points, unmapped } = await teleports(input);
  const maps = [...input.levels.values()].filter(
    (level) => level.mapId === 'map01' || level.mapId === 'map02',
  );
  const files = await input.references(maps, 'missing factory level path', (level, _, file) => {
    const bases = [];
    for (const { regionId, areas } of file.regions()) {
      for (const area of areas) {
        if (!isObject(area) || typeof area.isMain !== 'boolean') {
          continue;
        }
        const stageData: unknown = area.levelData;
        if (
          !Array.isArray(stageData) ||
          typeof regionId !== 'string' ||
          typeof area.index !== 'number' ||
          !Number.isInteger(area.index)
        ) {
          throw new Error('invalid base area');
        }
        const stages = stageData
          .filter(isObject)
          .toSorted((a, b) => Number(a.level) - Number(b.level));
        const stage = stages.at(-1);
        if (
          !stage ||
          !Array.isArray(stage.levelBounds) ||
          stage.levelBounds.length !== 1 ||
          !isObject(stage.levelBounds[0])
        ) {
          throw new Error('unsupported multi-bound base centre');
        }
        const bounds = stage.levelBounds[0];
        const start: unknown = bounds.start,
          size: unknown = bounds.size;
        if (!isVector(start) || !isVector(size) || size.some((v) => v <= 0)) {
          throw new Error('invalid base bounds');
        }
        const id = `${regionId}:${String(area.index)}`;
        bases.push({
          id,
          kind: 'base',
          level: level.id,
          scene: level.mapId,
          position: start.map((v, i) => v + size[i] / 2),
          availability: 'unknown',
          // Region centres are teleport anchors in the completed-world model.
          requiresGroundProjection: true,
          groundRange: [start[1], start[1] + size[1]],
          areaLevel: Number(stage.level),
        });
      }
    }
    return bases;
  });
  return () => {
    const baseIds = new Set<string>();
    const bases = files.flat();
    for (const { id } of bases) {
      if (baseIds.has(id)) throw Error('duplicate base');
      baseIds.add(id);
    }
    return { version: 1, source: input.identity, points: [...points, ...bases], unmapped };
  };
}
