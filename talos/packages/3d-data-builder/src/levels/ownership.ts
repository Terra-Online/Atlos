import type {
  MemoryPackObject,
  MemoryPackValue,
} from '3d-data-builder/formats/endfield/memory-pack';
import { GameState, type GameCondition } from '3d-data-builder/game/state/game-state';

import { node, list, text, isVector } from './facts.ts';
import type { Source } from './source.ts';

const vec = (v: MemoryPackValue | undefined): [number, number, number] => {
  if (isVector(v)) return [v[0], v[1], v[2]];
  const p = node(v);
  if (typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') {
    throw new Error('invalid position');
  }
  return [p.x, p.y, p.z];
};

const comparisons = [0, 1, 2, 3, 4, 5] as const;

const condition = (value: MemoryPackValue | undefined): GameCondition | null => {
  if (value == null) {
    return null;
  }
  const v = node(value),
    type = text(v.$type);
  if (type.includes('CombinedConditionRuntime')) {
    const children = list(v.subConditions).map(condition);
    if (children.some((c) => c === null) || ![0, 1].includes(Number(v.conditionOperator))) {
      throw new Error('unsupported combined prerequisite');
    }
    return {
      kind: Number(v.conditionOperator) === 0 ? 'all' : 'any',
      reverse: Boolean(v.reverse),
      conditions: children.filter((c) => c !== null),
    };
  }
  const kind = type.includes('SimpleConditionCheckQuestState')
    ? 'quest'
    : type.includes('SimpleConditionCheckMissionState')
      ? 'mission'
      : null;
  if (kind === null) {
    throw new Error(`unsupported prerequisite ${type}`);
  }
  const id = v[kind === 'quest' ? 'questId' : 'missionId'],
    compare = comparisons.find((op) => op === v.compareOperator),
    target = v.compareTarget;
  if (typeof id !== 'string' || compare === undefined || typeof target !== 'number') {
    throw new Error('invalid quest prerequisite');
  }
  return { kind, id, compare, target };
};

const lockKinds = new Map([
  [1, 'ScriptLock'],
  [2, 'MiniGame'],
  [4, 'Quest'],
  [5, 'Sludge'],
]);

export interface Owners {
  scenes: readonly string[];
  ids: readonly string[];
}

async function proxyTable(input: Source) {
  const registryPath = 'Data/Json/GameplayConfig/WorldEntityRegistry.json';
  const registry: MemoryPackObject = node(
    JSON.parse(new TextDecoder().decode(await input.read(registryPath))),
  );
  const proxies = node(registry.npcProxyBriefInfos);
  const table = node(
    JSON.parse(
      new TextDecoder().decode(await input.read('Data/Json/GameplayConfig/NpcProxyTable.json')),
    ),
  );
  const proxyLevels = node(table.dataTable);

  return { registryPath, proxies, proxyLevels };
}

export async function ownership(input: Source, { scenes, ids }: Owners) {
  // All IDs participate in ambiguity checks, even when only one point is requested.
  const wanted = new Set(ids);
  const levels = new Map<string, string>();
  const placements = new Map<
    string,
    { row: MemoryPackObject; level: string; path: string; kind: string }
  >();
  const locks = new Map<string, MemoryPackObject[]>();
  await input.directory(scenes, (level, path, file) => {
    for (const { kind, id, row } of file.placements()) {
      const previous = levels.get(id);
      if (previous !== undefined && previous !== level) throw Error('ambiguous entity ' + id);
      levels.set(id, level);
      if (wanted.has(id))
        placements.set(id, {
          level,
          path,
          kind,
          row: {
            position: row.position,
            progressLockCondition: row.progressLockCondition,
            createState: row.createState,
          },
        });
    }
    for (const { id, rows } of file.locks()) if (wanted.has(id)) locks.set(id, rows);
  });
  return async () => {
    const { registryPath, proxies, proxyLevels } = await proxyTable(input);
    const game = new GameState();
    const entities = ids.map((id) => {
      const placed = placements.get(id),
        proxy = proxies[id];
      if (!placed && !proxy) {
        throw new Error(`unresolved point ${id}`);
      }
      const proxyConfig = proxy ? node(proxyLevels[text(node(proxy).proxyId)]) : undefined;
      const level = placed?.level ?? text(proxyConfig?.levelId ?? '');
      const scene = input.sceneFor(level);
      if (!scenes.includes(scene)) throw new Error('unresolved scene for ' + id + ': ' + level);
      const unknown: string[] = [],
        row = placed?.row ?? node(proxy);
      let gate: GameCondition | null = null;
      try {
        gate = condition(row.progressLockCondition);
      } catch (error) {
        unknown.push(error instanceof Error ? error.message : String(error));
      }
      const prerequisite = gate ? { alternatives: game.requirements(gate) } : null;
      if (!placed) {
        unknown.push('npc-activation');
      }
      if (placed && row.createState !== 0) {
        unknown.push('script-spawn');
      }
      const pointLocks = (locks.get(id) ?? []).map((lock) => ({
        kind: lockKinds.get(Number(lock.unlockType)) ?? `Unknown:${text(lock.unlockType)}`,
        quests: typeof lock.questId === 'string' && lock.questId ? [lock.questId] : [],
        games: list(lock.miniGameIds).map(String),
      }));
      if (pointLocks.length) {
        unknown.push('interaction-runtime');
      }

      return {
        id,
        scene,
        level,
        position: vec(row.position),
        condition: prerequisite,
        locks: pointLocks,
        unknown,
        source: {
          path: placed?.path ?? registryPath,
          kind: placed?.kind ?? 'npc-proxy',
          createState: typeof row.createState === 'number' ? row.createState : null,
        },
      };
    });
    return { source: input.identity, entities, controls: game.controls() };
  };
}
