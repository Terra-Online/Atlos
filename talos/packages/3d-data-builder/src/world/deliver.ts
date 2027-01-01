import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

import { artifact, type Session } from '3d-data-builder';
import type { Client } from '3d-data-builder/client';
import { GiB } from '3d-data-builder/client/storage';
import { isCatalog, type Catalog } from '@endfield/noclip-format/oem';
import { regionCatalog } from '@endfield/noclip-format/region-delivery';

import { buildDelivery, repackDelivery, verifyDelivery } from './delivery/index.mjs';
import { catalogAt, checkScenes, releasePath, snapshot, verifyRelease } from './files.ts';

export interface Delivery {
  target: 'delivery';
  from?: string;
  inputKey?: string;
  editions?: string[];
  mount?: string;
  mode?: 'range' | 'parts';
  scenes?: string[];
  flattenLayers?: boolean;
  compactMaterials?: boolean;
  targetKiB?: number;
}

async function edition(dir: string, client: Client) {
  const receipt = JSON.parse(await readFile(join(dir, 'receipt.json'), 'utf8'));
  const file = regionCatalog(receipt.mount);
  const verified = await verifyDelivery('/' + file, dir);
  if (!verified?.materialized) throw Error('Expected materialized edition');
  const data = JSON.parse(
    brotliDecompressSync(await readFile(join(dir, 'public', file))).toString(),
  );
  if (
    !isCatalog(data) ||
    data.source.contentHash !== client.source.contentHash ||
    data.source.buildGuid !== client.source.buildGuid
  )
    throw Error('Expected a matching World edition');
  return data;
}

export async function deliver(session: Session, root: string, client: Client, req: Delivery) {
  if ([req.from, req.inputKey, req.editions?.length].filter(Boolean).length !== 1)
    throw Error('Choose one --input-key, --from or a list of --edition directories');
  const { mount, mode = 'range', targetKiB, flattenLayers = false, compactMaterials = false } = req;
  const repack = req.editions?.length;
  if (
    repack &&
    (!mount ||
      req.scenes ||
      req.mode ||
      targetKiB !== undefined ||
      flattenLayers ||
      compactMaterials)
  )
    throw Error('Repack complete editions with --mount only');
  if (mount) regionCatalog(mount);
  if (mode !== 'range' && mode !== 'parts') throw Error('Choose range or parts');
  if (targetKiB !== undefined && (!Number.isSafeInteger(targetKiB) || targetKiB <= 0))
    throw Error('Invalid shard size');

  const dirs: string[] = [];
  const catalogs: Catalog[] = [];
  const sources: string[] = [];
  let bytes = 0;
  if (req.inputKey) {
    const preview = await session.open(req.inputKey, true);
    const recipe = preview.receipt.recipe;
    if (
      recipe.owner !== 'world-data' ||
      recipe.name !== 'preview' ||
      recipe.inputs.client !== client.identity
    )
      throw Error('Expected a selected preview from the same build');
    const dir = releasePath(preview);
    dirs.push(dir);
    catalogs.push(await catalogAt(dir, client));
    sources.push(preview.content);
    bytes = preview.bytes;
  } else {
    for (const raw of req.editions ?? [req.from!]) {
      const dir = resolve(raw);
      const c = repack ? await edition(dir, client) : await catalogAt(dir, client);
      if (!c.navigation || !c.pointScenes || c.framing?.version !== 7)
        throw Error('Expected v7 preview and navigation');
      const files = await snapshot(root, dir);
      dirs.push(dir);
      catalogs.push(c);
      sources.push(files.digest);
      bytes += files.bytes;
    }
  }
  const available = catalogs.flatMap((c) => Object.keys(c.packages));
  const scenes = [...(req.scenes ?? available)].sort();
  if (
    !scenes.length ||
    scenes.some((s) => !available.includes(s)) ||
    new Set(scenes).size !== scenes.length
  )
    throw Error('Missing or overlapping scenes');
  // Projection changes the release ID even if all original scenes were requested.
  const project = !repack && !!(req.scenes || mount || flattenLayers);
  const target = artifact({
    name: 'delivery',
    version: 1,
    budget: bytes * (repack ? 4 : flattenLayers ? 3 : 1) + GiB,
    inputs: {
      client: client.identity,
      scenes,
      sources,
      project,
      repack: !!repack,
      mount: mount ?? null,
      mode,
      targetKiB: targetKiB ?? null,
      flattenLayers,
      compactMaterials,
    },
    async run(_, out) {
      const dest = join(out, 'delivery');
      if (!repack && !req.inputKey) await verifyRelease(dirs[0], client, available, 'preview');
      const receipt = repack
        ? await repackDelivery(dirs, dest, mount, undefined)
        : await buildDelivery(dirs[0], dest, {
            mode,
            mount,
            write: true,
            flattenLayers,
            compactMaterials,
            scene: project ? scenes.join(',') : undefined,
            target: targetKiB === undefined ? undefined : targetKiB * 1024,
          });
      const verified = await verifyDelivery('/' + receipt.catalog, dest);
      if (
        !verified?.materialized ||
        verified.source.buildGuid !== client.source.buildGuid ||
        verified.source.contentHash !== client.source.contentHash
      )
        throw Error('Unexpected delivery source');
      const final = JSON.parse(
        brotliDecompressSync(await readFile(join(dest, 'public', receipt.catalog))).toString(),
      );
      if (!isCatalog(final)) throw Error('Incomplete delivery');
      checkScenes(final, scenes);
      if (req.inputKey) await session.open(req.inputKey, true);
      else
        for (const [i, dir] of dirs.entries())
          if ((await snapshot(root, dir)).digest !== sources[i])
            throw Error('Input changed while producing delivery');
    },
  });
  return { client, target, steps: [target] };
}
