import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { enqueueSeoOgPublishChanges } from '../seo-og-publish-queue.js';
import {
  deployChannel, IMAGE_HEIGHT, IMAGE_WIDTH, SEO_REGION_OG_STATE_FILE, SEO_STATE_VERSION, seoOgOutputDir,
  shouldBuildImagesOnly, shouldBuildPointImages, shouldForceAllImages, shouldForceImages,
  shouldGenerateImages, shouldRefreshOgStateOnly,
} from './config.mjs';
import { coverFilename, coverModes, loadRegionSource, overviewPlacements, readCover } from './region-catalog.mjs';
import { pathExists } from './io.mjs';
import { jpegDigest } from './jpeg.mjs';
import { buildOverviewSignature, generateOverviewImage } from './og.mjs';
import { loadBuildState, pruneStaleFiles, writeBuildState } from './state.mjs';

// One finished cover can serve both locales. Only generated output enters
// the publication queue, so rebuilding or pruning cannot modify the originals.
async function validateCover(bytes, file) {
  const { default: sharp } = await import('sharp');
  const { format, width, height } = await sharp(bytes).metadata();
  if (format !== 'jpeg' || width !== IMAGE_WIDTH || height !== IMAGE_HEIGHT) {
    throw new Error(`Expected a ${IMAGE_WIDTH}×${IMAGE_HEIGHT} JPEG at ${file}`);
  }
}

export async function syncRegionOverviews(sharedFingerprints) {
  const rendering = deployChannel === 'prod' && shouldGenerateImages && (
    shouldBuildImagesOnly || shouldBuildPointImages || shouldForceImages || shouldForceAllImages || shouldRefreshOgStateOnly
  );
  if (!rendering) return;

  const { catalogs, regionMap, areas } = await loadRegionSource();
  const placements = overviewPlacements(catalogs.en, regionMap, areas).flatMap((base) =>
    coverModes.map((mode) => ({
      ...base, mode, original: base.image, baseId: base.id,
      id: coverFilename(mode, base.id), image: coverFilename(mode, base.image),
    })));
  const previous = await loadBuildState(SEO_REGION_OG_STATE_FILE);
  const next = { version: SEO_STATE_VERSION, entries: {} };
  const uploadIds = [];
  for (const placement of placements) {
    const point = {
      id: placement.baseId,
      regionKey: placement.regionKey,
      region: regionMap[placement.regionKey],
      marker: { pos: placement.center, tier: 0 },
      mapLabels: [],
      overview: true,
      ogImagePath: path.join(seoOgOutputDir, placement.image),
    };
    const cover = await readCover(placement.mode, placement.original, placement.parent);
    if (cover) await validateCover(cover, `${placement.mode}/${placement.original}`);
    const signature = cover ? 'cover:' + jpegDigest(cover) : await buildOverviewSignature(point, sharedFingerprints);
    const prior = previous.entries?.[placement.id];
    const exists = await pathExists(point.ogImagePath);
    if (shouldRefreshOgStateOnly) {
      if (!exists) throw new Error(`Cannot refresh region OG state: ${placement.image} is missing.`);
      if (cover && !cover.equals(await readFile(point.ogImagePath))) {
        throw new Error(`Rebuild ${placement.image} before refreshing its state: the original has changed.`);
      }
      next.entries[placement.id] = prior?.signature === signature ? prior : { signature };
      continue;
    }
    if (!shouldForceImages && !shouldForceAllImages && prior?.signature === signature && exists) {
      next.entries[placement.id] = prior;
      continue;
    }
    if (cover) await writeFile(point.ogImagePath, cover);
    const digest = cover ? jpegDigest(cover) : await generateOverviewImage(point);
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
