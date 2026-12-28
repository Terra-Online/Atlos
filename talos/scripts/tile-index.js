import fs from 'fs-extra';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseTile, tileBlock } from '../src/data/map/tilePath.js';

const normalizePath = (input) => input.replace(/\\/g, '/');

export const isExcludedClipDir = (name) => name.toLowerCase() === 'jinlong';

const walkFiles = async (dir, baseDir, collector) => {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.DS_Store') continue;
    const fullPath = path.resolve(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(fullPath, baseDir, collector);
      continue;
    }
    collector.push(normalizePath(path.relative(baseDir, fullPath)));
  }
};

export const collectClipFiles = async (clipsDir, inventory) => {
  const rawClipFiles = inventory ?? [];
  if (!inventory) await walkFiles(clipsDir, clipsDir, rawClipFiles);
  return rawClipFiles
    .filter((relativePath) => relativePath !== 'index.html' && !relativePath.startsWith('_index/'))
    .sort((a, b) => a.localeCompare(b));
};

// Source and frozen copies have separate caches. Always enumerate the actual
// paths and check the file identity before reusing a byte digest.
export async function tileDigests(directory, tiles, cache) {
  const saved = cache ? await fs.readJson(cache).catch(() => null) : null;
  const entries = {};
  let changed = false;
  const pending = tiles.values();
  await Promise.all(Array.from({ length: 32 }, async () => {
    for (const file of pending) {
      const name = path.join(directory, file);
      let signature;
      if (cache) {
        const s = await fs.stat(name, { bigint: true });
        signature = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
        const prior = saved?.[file];
        if (prior?.[0] === signature && /^[a-f0-9]{64}$/.test(prior[1])) {
          entries[file] = prior;
          continue;
        }
      }
      entries[file] = [signature, createHash('sha256').update(await fs.readFile(name)).digest('hex')];
      changed = true;
    }
  }));
  if (cache && (changed || Object.keys(saved ?? {}).length !== tiles.length)) {
    const tmp = cache + '.' + randomUUID();
    try {
      await fs.outputJson(tmp, entries);
      await fs.rename(tmp, cache);
    } catch (error) {
      await fs.remove(tmp).catch(() => {});
      console.warn('[tiles] Could not cache tile digests:', error.message);
    }
  }
  return entries;
}

/** Hash paths and bytes so additions, removals and same-size repairs all change the block. */
export const collectTileHashes = async (publicDir, isExcludedRegion, cacheDir, inventory) => {
  const versions = {};
  for (const source of ['clips', 'satellite']) {
    const directory = path.join(publicDir, source);
    if (!(await fs.pathExists(directory))) continue;
    const hashes = new Map();
    const tiles = (await collectClipFiles(directory)).sort().flatMap((file) => {
      const tile = parseTile(file);
      return tile && !isExcludedRegion(tile.region) ? [{ file, region: tile.region, block: tileBlock(tile) }] : [];
    });
    // Parallel reads must not make the revision depend on completion order.
    const digests = await tileDigests(directory, tiles.map(tile => tile.file), cacheDir && path.join(cacheDir, source + '.json'));
    for (const { file, region, block } of tiles) {
      if (inventory) inventory[source + '/' + file] = digests[file][1];
      const digest = Buffer.from(digests[file][1], 'hex');
      for (const key of [region, block]) {
        if (!hashes.has(key)) hashes.set(key, createHash('sha256'));
        hashes.get(key).update(`${file}\0`).update(digest);
      }
    }
    versions[source] = Object.fromEntries(
      [...hashes].map(([block, hash]) => [block, hash.digest().subarray(0, 8).toString('base64url')]),
    );
  }
  return versions;
};

// A frozen build-only reference preserves already published region URLs.
// Large redraws and entirely new regions use the current region digest instead
// of sending a growing override map. Neither case depends on release history.
export function tileRevisions(current, baseline) {
  const revisions = {};
  for (const [source, hashes] of Object.entries(current)) {
    const base = baseline[source] ?? {};
    const output = revisions[source] = {};
    const changes = new Map();
    for (const [key, digest] of Object.entries(hashes)) {
      const slash = key.indexOf('/');
      if (slash < 0) {
        output[key] = digest;
      } else if (base[key] !== digest) {
        const region = key.slice(0, slash);
        if (!changes.has(region)) changes.set(region, []);
        changes.get(region).push(key);
      }
    }
    for (const region of Object.keys(output)) {
      const keys = changes.get(region) ?? [];
      if (!base[region] || keys.length > 64) continue;
      output[region] = base[region];
      for (const key of keys) output[key] = hashes[key];
    }
  }
  return revisions;
}

const toRanges = (values) => {
  if (values.length === 0) return [];
  const uniqueSorted = [...new Set(values)].sort((a, b) => a - b);

  const ranges = [];
  let start = uniqueSorted[0];
  let prev = uniqueSorted[0];

  for (let i = 1; i < uniqueSorted.length; i += 1) {
    const current = uniqueSorted[i];
    if (current === prev + 1) {
      prev = current;
      continue;
    }
    ranges.push(start, prev);
    start = current;
    prev = current;
  }

  ranges.push(start, prev);
  return ranges;
};

const compressRegionCoverage = (regionCoverage) => {
  const compressedZooms = {};

  Object.keys(regionCoverage)
    .sort((a, b) => Number(a) - Number(b))
    .forEach((zoom) => {
      const layers = regionCoverage[zoom];
      const compressedLayers = {};

      Object.keys(layers)
        .sort((a, b) => {
          if (a === '') return -1;
          if (b === '') return 1;
          return a.localeCompare(b);
        })
        .forEach((suffix) => {
          const rows = layers[suffix];
          const compressedRows = {};
          Object.keys(rows)
            .sort((a, b) => Number(a) - Number(b))
            .forEach((y) => {
              compressedRows[y] = toRanges(rows[y]);
            });
          compressedLayers[suffix] = compressedRows;
        });

      compressedZooms[zoom] = compressedLayers;
    });

  return compressedZooms;
};

export const buildCompressedTileCoverage = (clipFiles) => {
  const rawCoverage = collectTileData(clipFiles);
  return Object.fromEntries(
    Object.keys(rawCoverage)
      .sort((a, b) => a.localeCompare(b))
      .map((region) => [region, compressRegionCoverage(rawCoverage[region])]),
  );
};

const collectTileData = (clipFiles) => {
  const regionCoverage = {};

  clipFiles.forEach((filePath) => {
    const tile = parseTile(filePath);
    if (!tile) return;
    const { region, zoom, layer, x, y } = tile;

    if (!Number.isFinite(x) || !Number.isFinite(y)) return;

    const zoomCoverage = (regionCoverage[region] ??= {});
    const layerCoverage = (zoomCoverage[zoom] ??= {});
    const rowCoverage = (layerCoverage[layer] ??= {});
    const row = (rowCoverage[String(y)] ??= []);
    row.push(x);
  });

  return regionCoverage;
};

export const buildClipIndex = async ({ distDir = './dist', source = 'clips', files } = {}) => {
  const resolvedDist = path.resolve(distDir);
  const clipsDir = path.resolve(resolvedDist, source);

  if (!(await fs.pathExists(clipsDir)) && !files?.some(file => file.startsWith(source + '/'))) {
    return {
      generated: false,
      reason: `${source} directory does not exist`,
      expectedClipFiles: [],
      tileFiles: [],
      indexFiles: [],
    };
  }

  const clipFiles = await collectClipFiles(clipsDir, files?.filter(file => file.startsWith(source + '/'))
    .map(file => file.slice(source.length + 1)));

  const regionCoverageRaw = collectTileData(clipFiles);
  const regions = Object.keys(regionCoverageRaw).sort((a, b) => a.localeCompare(b));

  const indexDir = path.resolve(clipsDir, '_index');
  const coverageDir = path.resolve(indexDir, 'coverage');
  await fs.emptyDir(indexDir);
  await fs.ensureDir(coverageDir);

  // Keep the timestamp in the build result only: both publishers skip identical index bytes.
  const generatedAt = new Date().toISOString();
  const coverageFiles = [];

  for (const region of regions) {
    const payload = {
      version: 1,
      region,
      zooms: compressRegionCoverage(regionCoverageRaw[region]),
    };

    const regionFile = path.resolve(coverageDir, `${region}.v1.json`);
    await fs.writeJson(regionFile, payload);
    coverageFiles.push(`_index/coverage/${region}.v1.json`);
  }

  const manifestRelativePath = '_index/manifest.v1.json';
  const manifestPath = path.resolve(clipsDir, manifestRelativePath);
  const manifest = {
    version: 1,
    clipFileCount: clipFiles.length,
    regions,
    tileFiles: clipFiles,
    coverageFiles,
  };
  await fs.writeJson(manifestPath, manifest);

  const indexFiles = [manifestRelativePath, ...coverageFiles].sort((a, b) => a.localeCompare(b));
  // The SPA shell shares this top-level path but is not imagery. Retain it
  // during publishing reconciliation without advertising it as a tile file.
  const entryFiles = await fs.pathExists(path.resolve(clipsDir, 'index.html')) ? ['index.html'] : [];
  const expectedClipFiles = [...clipFiles, ...indexFiles, ...entryFiles]
    .map((relativePath) => `${source}/${relativePath}`)
    .sort((a, b) => a.localeCompare(b));

  return {
    generated: true,
    generatedAt,
    regions,
    tileFileCount: clipFiles.length,
    coverageFileCount: coverageFiles.length,
    expectedClipFiles,
    tileFiles: clipFiles,
    indexFiles,
    manifestRelativePath: `${source}/${manifestRelativePath}`,
  };
};

export function uploadFilePath(distDir, file) {
  const tile = process.env.ATLOS_TILE_DIR && /^(clips|satellite)\//.test(file) &&
    parseTile(file.slice(file.indexOf('/') + 1));
  return path.resolve(tile ? process.env.ATLOS_TILE_DIR : distDir, file);
}

// Indexes may replace old files, so substitute the new index names before
// intersecting the combined file list with the upload plan.
export async function uploadInventory(distDir, appPath) {
  const files = [];
  await walkFiles(distDir, distDir, files);
  const layer = process.env.ATLOS_TILE_DIR;
  const receipt = path.join(distDir, '.atlos-build.json');
  const expected = files.includes('.atlos-build.json') && (await fs.readJson(receipt)).tileDigest;
  if ((expected || layer) && (!expected || !layer || path.basename(layer) !== expected)) {
    throw new Error('Split tile build requires the matching layer. Use pnpm run publish.');
  }
  if (layer && !appPath) {
    for (const source of ['clips', 'satellite']) {
      await walkFiles(path.join(layer, source), layer, files);
    }
  }
  const tileIndexes = [];
  if (!appPath) {
    for (const source of ['clips', 'satellite']) {
      const index = await buildClipIndex({ distDir, source, files });
      tileIndexes.push({ source, index });
      console.log(`[tiles] ${source}: ${index.generated ? `${index.tileFileCount} files indexed` : index.reason}`);
    }
  }
  const inventory = files.filter(file => !/^(clips|satellite)\/_index\//.test(file));
  for (const { source, index } of tileIndexes) {
    for (const file of index.indexFiles) inventory.push(source + '/' + file);
  }
  return { inventory, tileIndexes };
}

export const normalizeObjectKey = (input) => normalizePath(input).replace(/^\/+/, '');

export const toPrefixedObjectKey = (prefix, relativePath) => {
  const cleanPrefix = normalizeObjectKey(prefix).replace(/\/+$/, '');
  const cleanRelativePath = normalizeObjectKey(relativePath);
  return cleanPrefix ? `${cleanPrefix}/${cleanRelativePath}` : cleanRelativePath;
};
