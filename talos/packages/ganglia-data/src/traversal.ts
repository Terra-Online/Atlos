import { link, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { artifact, hash } from '3d-data-builder';
import { unchanged, type Client } from '@atlos/game-client';
import { z } from 'zod';

import { gameplayCatalog, vec3, type Catalog, type Placement } from './catalog.ts';
import { fromGame, profiles, type Scene } from './extract.ts';
import { traversalWalls } from './extractor/game/ground-data.ts';
import { normalize, type Facts, type Movement, type Traversal } from './facts.ts';
import type { Snapshot } from './prepare.ts';
import { collisionName, groundName, manifestName } from './scene-pack.ts';
const placement = z.object({
  id: z.string(),
  level: z.string(),
  source: z.string(),
  position: vec3,
});

export const traversalBudget = 256 * 1024 ** 2;

// The completed scene compiler and World use the same terminal collision files.
// Re-evaluate both wall policies against the original authored controls. Copying
// the completed exclusions or replacing every unknown with "open" is unsound.
export function traversal(client: Client, scene: Scene, extractor: string, base: Snapshot) {
  const { source, physics } = base;
  const { states, navigationMask } = profiles[scene];
  return artifact({
    name: 'physics',
    version: 2,
    budget: traversalBudget,
    inputs: {
      client: client.identity,
      scene,
      source,
      extractor,
      states,
      navigationMask,
      progression: 'fully-enabled',
      base: physics.content,
      catalog: base.catalog.content,
    },
    async run(_, out) {
      await unchanged(client);
      const tmp = join(out, 'inputs');
      await mkdir(tmp);
      const controls = await fromGame<Record<string, unknown>>(client, tmp, 'air-walls', scene);
      if (
        controls.version !== 2 ||
        controls.scene !== scene ||
        !isDeepStrictEqual(controls.source, source)
      )
        throw Error('Mismatched source for traversal controls');
      const facts: Facts = JSON.parse(
        await readFile(join(physics.directory, 'facts.json'), 'utf8'),
      );
      const completed = traversalWalls(controls, 'completed');
      if (hash(completed) !== hash(facts.options.walls))
        throw Error('The selected scene does not match its completed traversal controls');
      const movement = await fromGame<Movement>(client, tmp, 'movement-settings');
      const devices = await fromGame<Traversal>(client, tmp, 'traversal-devices', scene);
      const next = await normalize(undefined, scene, source, movement, devices, {
        scene,
        source,
        options: facts.options,
        surfaces: [],
      });
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(next)), facts))
        throw Error('Traversal device or movement facts do not match the client');
      const settings = movement.assets.find((a) =>
        a.path.endsWith('/MovementSetting_Default.asset'),
      )?.settings;
      const { m_Bits: layerMask } = z
        .object({ m_Bits: z.int().positive() })
        .parse(settings?._collidableLayers);
      const placements: Placement[] = [];
      const { catalog } = gameplayCatalog(
        scene,
        source,
        await fromGame(client, tmp, 'interaction-points', scene),
        await fromGame(client, tmp, 'travel-points'),
        (p) => placements.push(p),
      );
      const selected: { catalog: Catalog } = JSON.parse(
        await readFile(join(base.catalog.directory, 'catalog.json'), 'utf8'),
      );
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(catalog)), selected.catalog))
        throw Error('Static targets, interactions or travel anchors do not match the client');
      facts.options.walls = traversalWalls(controls, 'fully-enabled');
      await writeFile(join(out, 'facts.json'), JSON.stringify(facts), { flag: 'wx' });
      await writeFile(join(out, 'traversal.json'), JSON.stringify({ placements, layerMask }), {
        flag: 'wx',
      });
      await rm(tmp, { recursive: true });
      for (const name of [manifestName, collisionName, groundName])
        await link(join(physics.directory, name), join(out, name));
      await unchanged(client);
    },
  });
}

// Used at development service startup, after checking the selected recipe and
// paired receipts. The renderer has to agree with these actual collision inputs.
export async function traversalState(snapshot: Snapshot) {
  const { physics, scene } = snapshot;
  const { selection } = JSON.parse(await readFile(join(physics.directory, manifestName), 'utf8'));
  const { options, unsupported }: Facts = JSON.parse(
    await readFile(join(physics.directory, 'facts.json'), 'utf8'),
  );
  const { navigationMask, states } = profiles[scene];
  const { placements, layerMask } = z
    .object({ placements: z.array(placement).min(1), layerMask: z.int().positive() })
    .parse(JSON.parse(await readFile(join(physics.directory, 'traversal.json'), 'utf8')));
  if (
    selection.sceneState !== 0 ||
    selection.area !== 0 ||
    !selection.solidsOnly ||
    !isDeepStrictEqual(selection.sceneStates, states) ||
    selection.layerMask !== layerMask
  )
    throw Error('Unsupported collision or area selection for ' + scene);
  return {
    placements,
    states,
    navigationMask,
    area: 0,
    layerMask,
    unsupported,
    wallCount: options.walls.length,
    wallDigest: hash(options.walls),
    unknownWalls: options.walls.filter((w) => w.state === 'unknown').length,
  };
}
