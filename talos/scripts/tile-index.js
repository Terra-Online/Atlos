import fs from 'fs-extra';
import path from 'node:path';
import { createHash } from 'node:crypto';

const TILE_FILE_RE = /^(-?\d+)_(-?\d+)(_[a-z0-9]+)?\.webp$/i;

const parseTile = (file) => {
  const parts = file.split('/');
  const [region, mode] = parts;
  const themed = parts.length === 4 && (mode === 'light' || mode === 'night');
  if (!themed && parts.length !== 3) return;
  const zoom = parts.at(-2);
  const match = parts.at(-1).match(TILE_FILE_RE);
  if (!/^\d+$/.test(zoom) || !match || (themed && match[3])) return;
  return { region, zoom, layer: themed ? mode : match[3] ?? '', x: Number(match[1]), y: Number(match[2]) };
};

const normalizePath = (input) => input.replace(/\\/g, '/');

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

export const collectClipFiles = async (clipsDir) => {
  const rawClipFiles = [];
  await walkFiles(clipsDir, clipsDir, rawClipFiles);
  return rawClipFiles
    .filter((relativePath) => relativePath !== 'index.html' && !relativePath.startsWith('_index/'))
    .sort((a, b) => a.localeCompare(b));
};

/** Use the tile keys and bytes that the build publishes for each source and region. */
export const collectTileVersions = async (publicDir, isExcludedRegion) => {
  const versions = {};
  for (const source of ['clips', 'satellite']) {
    const directory = path.join(publicDir, source);
    if (!(await fs.pathExists(directory))) continue;
    const hashes = new Map();
    const tiles = (await collectClipFiles(directory)).sort().flatMap((file) => {
      const tile = parseTile(file);
      return tile && !isExcludedRegion(tile.region) ? [{ file, region: tile.region }] : [];
    });
    // Read in parallel, but fold the digests in filename order to keep existing revisions.
    for (let start = 0; start < tiles.length; start += 64) {
      const digests = await Promise.all(tiles.slice(start, start + 64).map(async ({ file, region }) => ({
        file, region, digest: createHash('sha256').update(await fs.readFile(path.join(directory, file))).digest(),
      })));
      for (const { file, region, digest } of digests) {
        if (!hashes.has(region)) hashes.set(region, createHash('sha256'));
        hashes.get(region).update(`${file}\0`).update(digest);
      }
    }
    versions[source] = Object.fromEntries(
      [...hashes].map(([region, hash]) => [region, hash.digest().subarray(0, 8).toString('base64url')]),
    );
  }
  return versions;
};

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

export const buildClipIndex = async ({ distDir = './dist', source = 'clips' } = {}) => {
  const resolvedDist = path.resolve(distDir);
  const clipsDir = path.resolve(resolvedDist, source);

  if (!(await fs.pathExists(clipsDir))) {
    return {
      generated: false,
      reason: `${source} directory does not exist`,
      expectedClipFiles: [],
      tileFiles: [],
      indexFiles: [],
    };
  }

  const clipFiles = await collectClipFiles(clipsDir);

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

export const normalizeObjectKey = (input) => normalizePath(input).replace(/^\/+/, '');

export const toPrefixedObjectKey = (prefix, relativePath) => {
  const cleanPrefix = normalizeObjectKey(prefix).replace(/\/+$/, '');
  const cleanRelativePath = normalizeObjectKey(relativePath);
  return cleanPrefix ? `${cleanPrefix}/${cleanRelativePath}` : cleanRelativePath;
};
