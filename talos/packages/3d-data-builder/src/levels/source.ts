import { readInteractiveTable } from '3d-data-builder/formats/endfield/interactive-model';
import type { LevelConfig } from '3d-data-builder/formats/endfield/level-config';
import type { Context } from '3d-data-builder/install/context';
import { VfsGroup } from '3d-data-builder/install/vfs';

import { facts, type Facts } from './facts.ts';

type Visit = (file: Facts) => void | Promise<void>;

// A batch borrows one install and decoder. All consumers register before scan,
// so a late configuration reference can join an earlier directory entry.
export async function source(ctx: Context) {
  const build = await ctx.world.manifest();
  const identity = { buildGuid: build.guid, contentHash: build.contentHash };
  const reader = await ctx.memoryPack();
  const levels = await ctx.world.levelConfigs();
  const visits = new Map<string, Visit[]>();
  const read = async (path: string, missing = 'missing ' + path) => {
    const file = await ctx.vfs.find(VfsGroup.JsonData, path);
    if (!file) throw Error(missing);
    return file.readVerified();
  };
  async function loadTemplates() {
    const pool = await ctx.world.stringPool();
    const table = readInteractiveTable(
      await read('Data/Json/Interactive/InteractiveTable.json'),
      (id) => pool.get(id),
    );
    const cache = new Map<string, Promise<ReturnType<typeof reader.decode>>>();
    return {
      path(key: string) {
        const id = table.templates.get(key);
        return id === undefined ? undefined : table.templatePaths.get(id);
      },
      load(path: string) {
        return cache.getOrInsertComputed(path, async () =>
          reader.decode(await read(path), 'Beyond_Gameplay_InteractiveTemplateDataForMemoryPack'),
        );
      },
    };
  }
  let templates: ReturnType<typeof loadTemplates> | undefined;
  function watch(path: string, visit: Visit) {
    visits.getOrInsertComputed(path, () => []).push(visit);
  }
  const sceneFor = (level: string) =>
    levels.get(level)?.defaultState.exportedSceneConfigPath?.split('/')[0] ?? '';
  return {
    identity,
    levels,
    sceneFor,
    read,
    reader,
    templates: () => (templates ??= loadTemplates()),
    async directory(
      scenes: readonly string[],
      visit: (level: string, path: string, file: Facts) => void,
    ) {
      const group = await ctx.vfs.group(VfsGroup.JsonData);
      for (const path of group.catalog.names()) {
        const level = /^Data\/Json\/LevelData\/([^/]+)\//.exec(path)?.[1];
        if (level && scenes.includes(sceneFor(level)))
          watch(path, (file) => visit(level, path, file));
      }
    },
    // Slots belong to logical references, including repeats. Physical file order
    // may instead follow the World directory or another map's first reference.
    async references<T>(
      selection: LevelConfig[],
      missing: string,
      project: (level: LevelConfig, path: string, file: Facts) => T | Promise<T>,
    ) {
      const lookup = await ctx.world.pathLookup();
      const slots: T[] = [];
      let next = 0;
      for (const level of selection) {
        for (const hash of level.levelDataPathHashes ?? []) {
          const path = lookup(hash);
          if (!path) throw Error(missing);
          const index = next++;
          watch(path, async (file) => {
            slots[index] = await project(level, path, file);
          });
        }
      }
      return slots;
    },
    async scan() {
      for (const [path, consumers] of visits) {
        const file = facts(
          reader.decode(await read(path), 'Beyond_Gameplay_LevelDataForMemoryPack'),
        );
        for (const consume of consumers) await consume(file);
        visits.delete(path);
      }
    },
  };
}
export type Source = Awaited<ReturnType<typeof source>>;
