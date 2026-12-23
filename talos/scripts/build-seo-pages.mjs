import path from 'node:path';
import fs from 'node:fs/promises';
import { enqueueSeoOgPublishChanges } from './seo-og-publish-queue.js';
import {
  configureSharpFonts, prepareOgBatch, buildOgWorklist, generateOgImagesInParallel, buildOgSignature,
  buildFallbackOgSignature, reusableJpeg,
} from './seo/og.mjs';
import {
  collectFingerprints, hashSignature, loadBuildState, removeLegacyFlatPointFiles, mergeScopedBuildState,
  writeBuildState, pruneStaleFiles,
} from './seo/state.mjs';
import {
  MAP_PATTERN_FILE, OBSERVATOR_LOGO_FILE, HARMONY_FONT_FILE, HARMONY_SC_FONT_FILE,
  HARMONY_TC_FONT_FILE, UDSHINGO_HK_DB_FONT_FILE, COINBASE_DISPLAY_FONT_FILE,
  COINBASE_DISPLAY_BOLD_FONT_FILE, ZILLA_SLAB_HIGHLIGHT_FONT_FILE, NOVECENTO_SLAB_BOLD_FONT_FILE,
  SEO_PAGE_STATE_FILE, SEO_OG_STATE_FILE, shouldBuildPreviewOnly, buildTarget, defaultLocale,
  siteUrl, langKey, ROOT, workerPreviewFile, shouldBuildImagesOnly, SEO_OUT_DIR, SEO_POINTS_OUT_DIR,
  shouldBuildPointImages, seoOgOutputDir, shouldRefreshOgStateOnly, SEO_STATE_VERSION,
  compactOg, FILE_FINGERPRINT_VERSION, OG_RENDER_SIGNATURE_VERSION, shouldWritePointFiles,
  shouldForcePointFiles, shouldForceImages, shouldForceAllImages, PUBLIC_OUT_DIR,
  shouldWriteWorkerPreview, deployChannel, POINT_HTML_FILE_PATTERN,
} from './seo/config.mjs';
import { loadPoints } from './seo/content.mjs';
import { writePreviewFile, buildHtmlSignature, buildPointHtml } from './seo/documents.mjs';
import { buildCoreSitemap, buildLlms, buildRobots } from './seo/site-documents.mjs';
import { buildRegionCatalogs, writeRegionCatalogFile } from './seo/region-catalog.mjs';
import { writeRegionPages } from './seo/region-pages.mjs';
import { syncRegionOverviews } from './seo/region-og.mjs';
import { pathExists } from './seo/io.mjs';

async function build() {
  if (shouldBuildPreviewOnly) {
    const { markers } = await loadPoints();
    await writePreviewFile(markers);
    console.log(`[seo] target=${buildTarget} locale=${defaultLocale} site=${siteUrl}`);
    console.log(`[seo] wrote point previews=${markers.length} to ${path.relative(ROOT, workerPreviewFile)}`);
    return;
  }

  await configureSharpFonts();
  const sharedOgFingerprints = await collectFingerprints([
    MAP_PATTERN_FILE,
    OBSERVATOR_LOGO_FILE,
    HARMONY_FONT_FILE,
    HARMONY_SC_FONT_FILE,
    HARMONY_TC_FONT_FILE,
    UDSHINGO_HK_DB_FONT_FILE,
    COINBASE_DISPLAY_FONT_FILE,
    COINBASE_DISPLAY_BOLD_FONT_FILE,
    ZILLA_SLAB_HIGHLIGHT_FONT_FILE,
    NOVECENTO_SLAB_BOLD_FONT_FILE,
  ]);
  const previousPageState = await loadBuildState(SEO_PAGE_STATE_FILE);
  const previousOgState = await loadBuildState(SEO_OG_STATE_FILE);

  const { markers, allMarkerTokens } = await loadPoints();

  if (!shouldBuildImagesOnly) {
    await fs.mkdir(SEO_OUT_DIR, { recursive: true });
    await removeLegacyFlatPointFiles();
    await fs.mkdir(SEO_POINTS_OUT_DIR, { recursive: true });
  }
  if (shouldBuildPointImages || shouldForceImages || shouldForceAllImages) {
    await fs.mkdir(seoOgOutputDir, { recursive: true });
  }

  if (shouldBuildImagesOnly) {
    // With an empty state (or a forced rebuild) the whole batch is already
    // known. Bake its artwork while the incremental signatures are computed.
    const allNeeded = !shouldRefreshOgStateOnly && (shouldForceImages || shouldForceAllImages ||
      markers.every(point => !previousOgState.entries?.[point.token]));
    const [{ worklist, nextState: scopedNextState, repack }, prepared] = await Promise.all([
      buildOgWorklist(markers, sharedOgFingerprints, previousOgState),
      allNeeded && markers.length ? prepareOgBatch(markers) : undefined,
    ]);
    const nextState = mergeScopedBuildState(previousOgState, scopedNextState, allMarkerTokens);
    const activeTokens = allMarkerTokens;
    const staleTokens = Object.keys(previousOgState.entries ?? {})
      .filter((token) => !activeTokens.has(token));
    if (shouldRefreshOgStateOnly) {
      const outputChecks = await Promise.all(markers.map(async (point) => ({
        token: point.token,
        exists: await pathExists(point.ogImagePath),
      })));
      const missingOutputs = outputChecks.filter(({ exists }) => !exists);
      if (missingOutputs.length > 0) {
        throw new Error(`Cannot refresh OG state: ${missingOutputs.length} image outputs are missing.`);
      }
      await enqueueSeoOgPublishChanges(seoOgOutputDir, { deleteTokens: staleTokens });
      await writeBuildState(SEO_OG_STATE_FILE, nextState);
      await pruneStaleFiles(seoOgOutputDir, '.jpg', activeTokens, new Set(Object.keys(previousOgState.entries ?? {})));
      await syncRegionOverviews(sharedOgFingerprints);
      console.log(`[seo] target=${buildTarget} locale=${defaultLocale} site=${siteUrl}`);
      console.log(`[seo] refreshed point image state=${markers.length}, output=${path.relative(ROOT, seoOgOutputDir)}`);
      return;
    }

    const checkpointState = {
      version: SEO_STATE_VERSION,
      fingerprintVersion: FILE_FINGERPRINT_VERSION,
      renderVersion: OG_RENDER_SIGNATURE_VERSION,
      entries: { ...previousOgState.entries },
    };
    let checkpointWrite = Promise.resolve();
    const pendingUploadTokens = [];
    await generateOgImagesInParallel(worklist, (point, completed, digest) => {
      if (digest) nextState.entries[point.token].jpegDigest = digest;
      checkpointState.entries[point.token] = nextState.entries[point.token];
      pendingUploadTokens.push(point.token);
      if (completed % 250 !== 0) return undefined;

      const snapshot = {
        ...checkpointState,
        entries: { ...checkpointState.entries },
      };
      const checkpointTokens = pendingUploadTokens.splice(0);
      checkpointWrite = checkpointWrite.then(async () => {
        await enqueueSeoOgPublishChanges(seoOgOutputDir, { uploadTokens: checkpointTokens });
        await writeBuildState(SEO_OG_STATE_FILE, snapshot);
      });
      return checkpointWrite;
    }, { prepared, repack });
    await checkpointWrite;
    await enqueueSeoOgPublishChanges(seoOgOutputDir, {
      uploadTokens: pendingUploadTokens,
      deleteTokens: staleTokens,
    });
    await writeBuildState(SEO_OG_STATE_FILE, nextState);
    await pruneStaleFiles(seoOgOutputDir, '.jpg', activeTokens, new Set(Object.keys(previousOgState.entries ?? {})));
    await syncRegionOverviews(sharedOgFingerprints);
    console.log(`[seo] target=${buildTarget} locale=${defaultLocale} site=${siteUrl}`);
    console.log(`[seo] generated point images=${worklist.length}/${markers.length}, output=${path.relative(ROOT, seoOgOutputDir)}`);
    return;
  }

  let pointShell, shellDigest;
  if (shouldWritePointFiles) {
    // A standalone data export uses Vite's development entry. A release
    // always uses the main bundle that belongs to this very artifact.
    const shell = process.env.SEO_PUBLIC_OUT_DIR
      ? await fs.readFile(path.join(PUBLIC_OUT_DIR, 'index.html'), 'utf8')
      : '<!doctype html><html><head><meta charset="utf-8"><meta property="og:type" content="website"></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>';
    pointShell = shell.replace(/((?:src|href)=["'])\.\//g, '$1/');
    shellDigest = hashSignature(pointShell);
  }
  const nextPageState = { version: SEO_STATE_VERSION, entries: {} };
  const nextOgState = {
    version: SEO_STATE_VERSION,
    fingerprintVersion: FILE_FINGERPRINT_VERSION,
    renderVersion: OG_RENDER_SIGNATURE_VERSION,
    entries: {},
  };
  const imageWorklist = [];
  const repack = new Map();
  for (let index = 0; index < markers.length; index += 1) {
    const point = markers[index];
    if (shouldWritePointFiles) {
      const htmlSignature = await buildHtmlSignature(point, shellDigest);
      nextPageState.entries[point.token] = { signature: htmlSignature };
      const pageStateSignature = previousPageState.entries?.[point.token]?.signature;
      if (shouldForcePointFiles || pageStateSignature !== htmlSignature || !(await pathExists(point.htmlPath))) {
        await fs.writeFile(point.htmlPath, buildPointHtml(point, pointShell));
      }
      if (shouldBuildPointImages || shouldForceImages || shouldForceAllImages) {
        const ogSignature = shouldBuildPointImages
          ? await buildOgSignature(point, sharedOgFingerprints)
          : await buildFallbackOgSignature(point, sharedOgFingerprints);
        const previous = previousOgState.entries?.[point.token];
        const previousSignature = previous?.signature;
        if (
          shouldForceImages
          || shouldForceAllImages
          || (compactOg && !previous?.compact)
          || previousSignature !== ogSignature
          || !(await pathExists(point.ogImagePath))
        ) {
          imageWorklist.push(point);
          const digest = reusableJpeg(previous, ogSignature);
          if (digest) repack.set(point.token, digest);
          nextOgState.entries[point.token] = compactOg ? { signature: ogSignature, compact: true } : { signature: ogSignature };
        } else {
          nextOgState.entries[point.token] = previous;
        }
      }
    }
    if ((index + 1) % 250 === 0) {
      console.log(`[seo] generated ${index + 1}/${markers.length} point pages`);
    }
  }

  await generateOgImagesInParallel(imageWorklist, (point, _count, digest) => {
    if (digest) nextOgState.entries[point.token].jpegDigest = digest;
  }, { fallback: !shouldBuildPointImages, repack });
  await syncRegionOverviews(sharedOgFingerprints);
  if (shouldWritePointFiles) {
    const pageState = mergeScopedBuildState(previousPageState, nextPageState, allMarkerTokens);
    await writeBuildState(SEO_PAGE_STATE_FILE, pageState);
    // Standalone Vite builds can copy older exports absent from the local
    // signature cache. Reconcile only managed point files in the output.
    const previousTokens = process.env.SEO_PUBLIC_OUT_DIR
      ? (await fs.readdir(SEO_POINTS_OUT_DIR)).filter(file => POINT_HTML_FILE_PATTERN.test(file)).map(file => file.slice(0, -5))
      : Object.keys(previousPageState.entries ?? {});
    await pruneStaleFiles(SEO_POINTS_OUT_DIR, '.html', allMarkerTokens, previousTokens);
  }
  if (shouldBuildPointImages || shouldForceImages || shouldForceAllImages) {
    const activeTokens = allMarkerTokens;
    const staleTokens = Object.keys(previousOgState.entries ?? {})
      .filter((token) => !activeTokens.has(token));
    await enqueueSeoOgPublishChanges(seoOgOutputDir, {
      uploadTokens: imageWorklist.map(point => point.token),
      deleteTokens: staleTokens,
    });
    const ogState = mergeScopedBuildState(previousOgState, nextOgState, activeTokens);
    await writeBuildState(SEO_OG_STATE_FILE, ogState);
    await pruneStaleFiles(seoOgOutputDir, '.jpg', activeTokens, new Set(Object.keys(previousOgState.entries ?? {})));
  }

  await fs.mkdir(PUBLIC_OUT_DIR, { recursive: true });
  const stalePointSitemaps = (await fs.readdir(PUBLIC_OUT_DIR))
    .filter((file) => /^sitemap-points-\d+\.xml$/i.test(file));
  await Promise.all(stalePointSitemaps.map((file) => fs.rm(path.resolve(PUBLIC_OUT_DIR, file), { force: true })));
  const indexable = deployChannel === 'prod';
  const includeIntel = process.env.SEO_SKIP_INTEL !== '1';
  let regions = [];
  if (await pathExists(path.join(PUBLIC_OUT_DIR, 'index.html'))) {
    const catalogs = await buildRegionCatalogs();
    const locale = langKey === 'zh' ? 'zh' : 'en';
    regions = await writeRegionPages(PUBLIC_OUT_DIR, catalogs[locale], { siteUrl, includeIntel, channel: deployChannel });
    await fs.writeFile(path.join(PUBLIC_OUT_DIR, 'region-cards.json'), JSON.stringify({
      channel: deployChannel, catalogs, regionPages: regions.map(({ code }) => code),
    }));
  }
  await fs.writeFile(path.resolve(PUBLIC_OUT_DIR, 'robots.txt'), buildRobots(indexable ? siteUrl : undefined));
  if (indexable) {
    await fs.writeFile(path.resolve(PUBLIC_OUT_DIR, 'sitemap.xml'), buildCoreSitemap(siteUrl, includeIntel, regions));
    await fs.writeFile(path.resolve(PUBLIC_OUT_DIR, 'llms.txt'), buildLlms(siteUrl, includeIntel, regions));
  } else {
    await Promise.all(['sitemap.xml', 'llms.txt'].map((filename) =>
      fs.rm(path.resolve(PUBLIC_OUT_DIR, filename), { force: true })));
  }

  if (shouldWriteWorkerPreview) {
    await writePreviewFile(markers);
    await writeRegionCatalogFile();
  }

  console.log(`[seo] target=${buildTarget} locale=${defaultLocale} site=${siteUrl}`);
  console.log(`[seo] generated point pages=${markers.length}, sitemap urls=${indexable ? 1 + Number(includeIntel) + regions.length : 0}`);
  if (shouldWriteWorkerPreview) {
    console.log(`[seo] wrote ${path.relative(ROOT, workerPreviewFile)}`);
  }
}

build().catch((err) => {
  console.error('[seo] build failed');
  console.error(err);
  process.exitCode = 1;
});
