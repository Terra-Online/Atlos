import { readLevelSplines } from '3d-data-builder/formats/endfield/level-splines';
import {
  isMemoryPackObject,
  type MemoryPackValue,
} from '3d-data-builder/formats/endfield/memory-pack';
import { waterRows } from '3d-data-builder/game/water/water-volumes';

export function isVector(value: unknown): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
  );
}
export function node(value: MemoryPackValue | undefined) {
  if (!isMemoryPackObject(value)) throw Error('expected a game data object');
  return value;
}
export const list = (value: MemoryPackValue | undefined) => (Array.isArray(value) ? value : []);
export function text(value: MemoryPackValue | undefined) {
  if (typeof value !== 'string' && typeof value !== 'number') throw Error('expected an identifier');
  return String(value);
}

// Row order within a file and kind is significant. Keep each view lazy so, for
// example, a missing interactives array cannot invalidate a travel-only read.
export function facts(value: MemoryPackValue) {
  let curves: ReturnType<typeof readLevelSplines> | undefined;
  return {
    *placements() {
      const data = node(value);
      for (const kind of ['interactives', 'enemies', 'npcs']) {
        for (const entry of list(data[kind])) {
          const row = node(entry);
          yield { kind, id: text(row.levelLogicId), row };
        }
      }
    },
    *locks() {
      for (const entry of list(node(value).interactiveLockData)) {
        const lock = node(entry);
        yield { id: text(lock.logicIdGlobal), rows: list(lock.locks).map(node) };
      }
    },
    *interactives() {
      if (!isMemoryPackObject(value) || !Array.isArray(value.interactives))
        throw Error('invalid level interactives');
      for (const row of value.interactives) {
        if (!isMemoryPackObject(row) || typeof row.entityDataIdKey !== 'string')
          throw Error('invalid interactive identity');
        yield { row, key: row.entityDataIdKey };
      }
    },
    splines: () => (curves ??= readLevelSplines(node(value))),
    water(level: string, tag: number, path: string) {
      return waterRows(value, level, tag, path);
    },
    devices() {
      if (
        !isMemoryPackObject(value) ||
        !Array.isArray(value.interactives) ||
        !Array.isArray(value.autoSpawnedInteractives)
      )
        throw Error('invalid level interactives');
      return { rows: value.interactives, spawned: value.autoSpawnedInteractives };
    },
    barriers() {
      if (!isMemoryPackObject(value) || !Array.isArray(value.airWalls))
        throw Error('invalid level walls');
      return {
        walls: value.airWalls,
        briefs: list(value.levelScriptBriefDataDict),
        interactives: list(value.interactives),
        source: value,
      };
    },
    *regions() {
      if (!isMemoryPackObject(value) || !Array.isArray(value.factoryRegions))
        throw Error('invalid factory regions');
      for (const region of value.factoryRegions) {
        if (!isMemoryPackObject(region) || !Array.isArray(region.areas))
          throw Error('invalid factory region');
        yield { regionId: region.regionId, areas: region.areas };
      }
    },
  };
}
export type Facts = ReturnType<typeof facts>;
