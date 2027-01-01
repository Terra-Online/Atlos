import { isObject } from '3d-data-builder/formats/unity/values';
import { routeHazards } from '3d-data-builder/game/route-hazards';
import type { LevelScripts } from '3d-data-builder/game/script-drivers';
import { createSteamHazardReader, scriptedSteamIds } from '3d-data-builder/game/steam-hazards';

import { createWallResolver } from './air-wall-state.ts';
import type { Source } from './source.ts';

const vector = (value: unknown): number[] => {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
  ) {
    throw new Error('invalid wall vector');
  }
  return value.map(Number);
};

export async function barriers(input: Source, scene: string) {
  const levels = [...input.levels.values()].filter((l) => l.mapId === scene);
  if (!levels.length) throw Error('unknown scene');
  const readSteam = await createSteamHazardReader(input);
  const files = await input.references(levels, 'missing level path', async (level, path, file) => {
    const data = file.barriers();
    const groups: unknown[] = [];
    const hazards: unknown[] = [];

    const steam: (Awaited<ReturnType<typeof readSteam>>[number] & {
      level: string;
      path: string;
    })[] = [];
    const briefs = new Map<string, unknown>();

    for (const entry of data.briefs) {
      if (
        Array.isArray(entry) &&
        (typeof entry[0] === 'string' ||
          typeof entry[0] === 'bigint' ||
          typeof entry[0] === 'number')
      ) {
        briefs.set(`${level.id}/${entry[0]}`, entry[1]);
      }
    }
    if (!isObject(data.source)) throw Error('invalid level walls');
    for (const zone of routeHazards(data.source)) {
      hazards.push({ ...zone, level: level.id, path });
    }
    for (const row of data.interactives) {
      for (const zone of await readSteam(row)) {
        steam.push({ ...zone, level: level.id, path });
      }
    }
    for (const group of data.walls) {
      if (!isObject(group) || !Array.isArray(group.polyLineWalls)) {
        throw new Error('invalid wall group');
      }
      for (const wall of group.polyLineWalls) {
        if (
          !isObject(wall) ||
          !isObject(wall.bounds) ||
          !Array.isArray(wall.bounds.m_center) ||
          !Array.isArray(wall.bounds.m_size)
        ) {
          throw new Error('missing wall bounds');
        }
        const center = vector(wall.bounds.m_center),
          size = vector(wall.bounds.m_size);
        if (size.some((v) => v < 0)) {
          throw new Error('negative wall size');
        }
        groups.push({
          level: level.id,
          groupId: group.groupId,
          scriptId: group.scriptId,
          slotId: group.slotId,
          defaultOn: group.defaultOn,
          condition: group.checkData,
          state: 'unknown',
          min: center.map((v, i) => v - size[i] / 2),
          max: center.map((v, i) => v + size[i] / 2),
          points: wall.posList,
          height: wall.heightRange,
          usage: wall.usage,
          navigationObstacle: wall.enableNavObstacle,
          pushDistance: wall.pushDis,
          padding:
            wall.usage === 4 && typeof wall.pushDis === 'number' ? Math.max(0, wall.pushDis) : 0,
        });
      }
    }
    return { groups, hazards, steam, briefs };
  });
  return () => {
    const groups = files.flatMap((f) => f.groups),
      hazards = files.flatMap((f) => f.hazards),
      steam = files.flatMap((f) => f.steam);
    const briefs = new Map(files.flatMap((f) => [...f.briefs]));
    const targets = new Set<string>();
    for (const wall of groups) {
      if (
        !isObject(wall) ||
        (typeof wall.groupId !== 'string' &&
          typeof wall.groupId !== 'number' &&
          typeof wall.groupId !== 'bigint')
      ) {
        throw new Error('invalid wall group identity');
      }
      if (String(wall.groupId) !== '0') {
        targets.add(String(wall.groupId));
      }
    }
    const steamIds = new Set(steam.map((zone) => zone.id));

    return {
      targets: new Set([...targets, ...steamIds]),
      resolve(scripts: LevelScripts) {
        const controlledSteam = scriptedSteamIds(scripts.scripts, steamIds, [...briefs.values()]);
        for (const zone of steam) {
          const unresolved =
            controlledSteam.has(zone.id) || scripts.undecoded > 0 || zone.state === 'unknown';
          hazards.push({
            ...zone,
            state: unresolved ? 'unknown' : 'active',
            activation: unresolved ? 'lifecycle-unresolved' : 'continuous-while-loaded',
            controlEvidence: {
              scriptReferenced: controlledSteam.has(zone.id),
              undecodedScripts: scripts.undecoded,
            },
          });
        }
        const resolveCompleted = createWallResolver({ ...scripts, briefs });
        const controlled = groups.map((wall) => {
          if (!isObject(wall)) {
            throw new Error('invalid exported wall');
          }
          return { ...wall, completed: resolveCompleted(wall) };
        });

        return {
          data: { version: 2, scene, source: input.identity, walls: controlled, hazards },
          steam: steam.length,
        };
      },
    };
  };
}
