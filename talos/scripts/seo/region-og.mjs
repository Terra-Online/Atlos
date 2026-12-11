import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { enqueueSeoOgPublishChanges } from '../seo-og-publish-queue.js';
import {
  REGION_FILE, ROOT, SEO_REGION_OG_STATE_FILE, SEO_STATE_VERSION, seoOgOutputDir,
  shouldBuildImagesOnly, shouldBuildPointImages, shouldForceAllImages, shouldForceImages,
  shouldGenerateImages, shouldRefreshOgStateOnly,
} from './config.mjs';
import { buildRegionCatalogs, overviewPlacements } from './region-catalog.mjs';
import { pathExists } from './io.mjs';
import { buildOverviewSignature, generateOverviewImage } from './og.mjs';
import { loadBuildState, pruneStaleFiles, writeBuildState } from './state.mjs';

// Region and subregion cards are painted with the point OG pipeline at build
// time. A request never renders a JPEG. About two dozen crops is small next
// to the point batch, so subregion images are included.
export async function syncRegionOverviews(sharedFingerprints) {
  const rendering = shouldGenerateImages && (
    shouldBuildImagesOnly || shouldBuildPointImages || shouldForceImages || shouldForceAllImages || shouldRefreshOgStateOnly
  );
  if (!rendering) return;

  const [catalogs, regionMap, valley, wuling] = await Promise.all([
    buildRegionCatalogs(),
    readJson(REGION_FILE),
    readJson(path.resolve(ROOT, 'src/data/map/subregionData/VL.json')),
    readJson(path.resolve(ROOT, 'src/data/map/subregionData/WL.json')),
  ]);
  const areas = new Map([...valley, ...wuling].map((area) => [area.id, area]));
  const placements = overviewPlacements(catalogs.en, regionMap, areas);
  const previous = await loadBuildState(SEO_REGION_OG_STATE_FILE);
  const next = { version: SEO_STATE_VERSION, entries: {} };
  const uploadIds = [];
  for (const placement of placements) {
    const point = {
      id: placement.id,
      regionKey: placement.regionKey,
      region: regionMap[placement.regionKey],
      marker: { pos: placement.center, tier: 0 },
      mapLabels: [],
      overview: true,
      ogImagePath: path.join(seoOgOutputDir, placement.image),
    };
    const signature = await buildOverviewSignature(point, sharedFingerprints);
    const prior = previous.entries?.[placement.id];
    const exists = await pathExists(point.ogImagePath);
    if (shouldRefreshOgStateOnly) {
      if (!exists) throw new Error(`Cannot refresh region OG state: ${placement.image} is missing.`);
      next.entries[placement.id] = prior?.signature === signature ? prior : { signature };
      continue;
    }
    if (!shouldForceImages && !shouldForceAllImages && prior?.signature === signature && exists) {
      next.entries[placement.id] = prior;
      continue;
    }
    const digest = await generateOverviewImage(point);
    next.entries[placement.id] = digest ? { signature, jpegDigest: digest } : { signature };
    uploadIds.push(placement.id);
  }
  const active = new Set(placements.map((placement) => placement.id));
  const previousIds = new Set(Object.keys(previous.entries ?? {}));
  const deleteIds = [...previousIds].filter((id) => !active.has(id));
  await enqueueSeoOgPublishChanges(seoOgOutputDir, { uploadTokens: uploadIds, deleteTokens: deleteIds });
  await writeBuildState(SEO_REGION_OG_STATE_FILE, next);
  await pruneStaleFiles(seoOgOutputDir, '.jpg', active, previousIds);
  console.log(`[seo] region overview images=${uploadIds.length}/${placements.length}`);
}

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
