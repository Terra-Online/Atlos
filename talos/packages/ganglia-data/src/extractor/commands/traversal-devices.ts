/* oxlint-disable no-await-in-loop -- decode and release level files, caching each small template once */
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { readInteractiveTable } from '@endfield/formats/endfield/interactive-model';
import { isObject } from '@endfield/formats/unity/values';
import { collectRaftTransports } from '@endfield/game-data/game/raft-transports';
import { ropePairs, traversalDevice } from '@endfield/game-data/game/traversal-devices';
import { withContext } from '@endfield/install/context';
import { VfsGroup } from '@endfield/install/vfs';

import { groundGeneratorIdentity } from '../game/ground-tile-cache.ts';
import { collectMovingSupports } from '../game/moving-supports.ts';
import { collectStaticSupports } from '../game/static-supports.ts';

export const summary = 'export rope references, movement-device parameters and conveyor authoring';
export const usage =
  'usage: endfield-extract traversal-devices <scene> -o <file> --config <config>';

/** @param args scene, output and install config @returns after exporting build-bound device inputs */
export const run = async (args: string[], log = console.log): Promise<void> => {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { output: { type: 'string', short: 'o' }, config: { type: 'string' } },
  });
  if (positionals.length !== 1 || !values.output) {
    throw new Error(usage);
  }
  const scene = positionals[0];
  await withContext(values.config, async (ctx) => {
    const read = async (path: string) => {
      const file = await ctx.vfs.find(VfsGroup.JsonData, path);
      if (!file) {
        throw new Error(`missing ${path}`);
      }
      return file.readVerified();
    };
    const pool = await ctx.world.stringPool(),
      reader = await ctx.memoryPack();
    const table = readInteractiveTable(
      await read('Data/Json/Interactive/InteractiveTable.json'),
      (id) => pool.get(id),
    );
    const paths = await ctx.world.pathLookup();
    const levels = [...(await ctx.world.levelConfigs()).values()].filter(
      (level) => level.mapId === scene,
    );
    if (levels.length === 0) {
      throw new Error(`unknown scene ${scene}`);
    }
    const devices = [],
      templates = new Map<string, unknown>();
    let files = 0,
      autoSpawnedReferences = 0;
    for (const level of levels) {
      for (const hash of level.levelDataPathHashes ?? []) {
        const path = paths(hash);
        if (!path) {
          throw new Error('missing level path');
        }
        const data = reader.decode(await read(path), 'Beyond_Gameplay_LevelDataForMemoryPack');
        if (
          !isObject(data) ||
          !Array.isArray(data.interactives) ||
          !Array.isArray(data.autoSpawnedInteractives)
        ) {
          throw new Error('invalid level interactives');
        }
        files++;
        autoSpawnedReferences += data.autoSpawnedInteractives.length;
        const spawned = new Set<string>();
        for (const id of data.autoSpawnedInteractives) {
          if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id)) {
            throw new Error('invalid automatic spawn reference');
          }
          spawned.add(id);
        }
        for (const row of data.interactives) {
          const device = traversalDevice(row, level.id);
          if (!device) {
            continue;
          }
          devices.push({ ...device, source: path, autoSpawned: spawned.has(device.id) });
          if (!templates.has(device.template)) {
            const templateId = table.templates.get(device.template);
            const templatePath =
              templateId === undefined ? undefined : table.templatePaths.get(templateId);
            if (!templatePath) {
              throw new Error(`missing device template ${device.template}`);
            }
            const template = reader.decode(
              await read(templatePath),
              'Beyond_Gameplay_InteractiveTemplateDataForMemoryPack',
            );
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
      }
    }
    const ropes = ropePairs(devices),
      build = await ctx.world.manifest();
    const conveyors = (await ctx.world.dynamicEntities(scene)).flatMap((entity) => {
      const conveyor = entity.conveyor;
      if (!conveyor) {
        return [];
      }
      return [
        {
          id: entity.uid?.toString() ?? null,
          grid: entity.grid,
          ...conveyor,
          ...(conveyor.kind === 'group' ? {} : { group: conveyor.group.toString() }),
          resources: entity.resourceGroups,
          gates: entity.gates,
          motionValidation: 'unresolved',
        },
      ];
    });
    const moving = await collectMovingSupports(ctx, scene);
    const structures = await collectStaticSupports(
      ctx,
      scene,
      new Set(
        [...moving.supports, ...moving.following, ...moving.staticSupports].map(
          (value) => value.id,
        ),
      ),
    );
    const rafts = await collectRaftTransports(ctx, scene);
    await writeFile(
      values.output!,
      JSON.stringify({
        version: 1,
        exportRevision: 2,
        generator: await groundGeneratorIdentity(),
        scene,
        source: { buildGuid: build.guid, contentHash: build.contentHash },
        coverage: {
          levels: levels.length,
          files,
          autoSpawnedReferences,
          scope: 'authored-interactives',
          conveyorRecords: conveyors.length,
        },
        devices,
        conveyors,
        movingSupports: [...moving.supports, ...structures.circularSupports],
        transports: rafts.transports,
        unsupportedTransports: rafts.unsupported,
        staticSupports: [...moving.staticSupports, ...structures.supports],
        structuralObjects: structures.objects,
        unsupportedStructures: structures.unsupported,
        followingSupports: moving.following,
        unsupportedMovingSupports: moving.unsupported,
        templates: Object.fromEntries(templates),
        ropes,
      }),
    );
    log(
      `${devices.length} devices, ${ropes.pairs.length} reciprocal rope pairs, ${ropes.unpaired.length} unpaired rope endpoints, ${conveyors.length} conveyor records, ${moving.supports.length} moving supports`,
    );
  });
};
