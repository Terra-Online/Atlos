import { isFrameless, markerImageKey } from '../../src/services/assets/markerKeys.js';
import { renderBatches, share } from './frame-pool.mjs';
import { readScaledTile } from './scaled-tiles.mjs';
import { blit, darken } from './raster.mjs';
import { selectTileZoom } from './tiles.mjs';
import path from 'node:path';
import { writeJpeg } from './jpeg.mjs';
import { nativeRenderer } from './native.mjs';
import os from 'node:os';
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import fsSync from 'node:fs';
import { getSprite, labelKey, markerKey, markerSignature, prepareArtwork } from './artwork.mjs';
import {
  WORK_IMAGE_WIDTH, WORK_IMAGE_HEIGHT, HARMONY_FONT_DIR, ROOT,
  LOCAL_FONT_DIR, sharpConcurrency, SAMPLE_IMAGE_WIDTH, TILE_IMAGE_SIZE, SAMPLE_IMAGE_HEIGHT,
  OG_RENDER_SIGNATURE_VERSION, OG_RENDER_RECIPE, buildTarget,
  defaultLocale, langKey, htmlLang,
  IMAGE_WIDTH, IMAGE_HEIGHT, OG_PIXEL_RATIO, MAP_PATTERN_FILE, OBSERVATOR_LOGO_FILE,
  COINBASE_DISPLAY_FONT_FILE, UDSHINGO_HK_DB_FONT_FILE, ZILLA_SLAB_HIGHLIGHT_FONT_FILE,
  NOVECENTO_SLAB_BOLD_FONT_FILE, LEAFLET_TILE_SIZE, SAMPLE_TO_WORK_SCALE, WORK_IMAGE_CROP_TOP,
  CLIPS_DIR, compactOg, useLegacyOgPipeline, seoOgConcurrency, SEO_STATE_VERSION, FILE_FINGERPRINT_VERSION,
  shouldForceImages, shouldForceAllImages, shouldRefreshOgStateOnly,
} from './config.mjs';
import { pathExists } from './io.mjs';
import { escapeXmlAttribute } from './text.mjs';
import { markerToPixel } from './content.mjs';
import { hashSignature, collectFingerprints } from './state.mjs';

let sharp;
const renderCache = new Map();
const pathExistsCache = new Map();
// Store in-flight promises too: concurrent points share the same render work.
function cachedRender(key, render) {
  if (!renderCache.has(key)) renderCache.set(key, render());
  return renderCache.get(key);
}

function cachedPathExists(file) {
  if (!pathExistsCache.has(file)) {
    pathExistsCache.set(file, pathExists(file));
  }
  return pathExistsCache.get(file);
}

function workMapMask() {
  return cachedRender('mask:work', () => Buffer.from(`
    <svg width="${WORK_IMAGE_WIDTH}" height="${WORK_IMAGE_HEIGHT}" viewBox="0 0 ${WORK_IMAGE_WIDTH} ${WORK_IMAGE_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="mask" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#000000" stop-opacity="0"/>
          <stop offset="0.48" stop-color="#000000" stop-opacity="0.08"/>
          <stop offset="1" stop-color="#000000" stop-opacity="0.58"/>
        </linearGradient>
      </defs>
      <rect width="${WORK_IMAGE_WIDTH}" height="${WORK_IMAGE_HEIGHT}" fill="url(#mask)"/>
    </svg>
  `));
}

function workMapMaskInput() {
  return cachedRender('mask:work:raster', () => sharp(workMapMask()).png().toBuffer());
}

function rawOptions(image) {
  return {
    width: image.info.width,
    height: image.info.height,
    channels: image.info.channels,
  };
}

function sharpFromRaw(image) {
  return sharp(image.data, { raw: rawOptions(image) });
}

async function toRaw(image) {
  return image.raw().toBuffer({ resolveWithObject: true });
}

export async function configureSharpFonts() {
  if (sharp) return;

  const fontconfigDir = path.resolve(os.tmpdir(), 'talos-seo-fontconfig');
  const fontconfigCacheDir = path.resolve(fontconfigDir, 'cache');
  const fontconfigFile = path.resolve(fontconfigDir, 'fonts.conf');
  await fs.mkdir(fontconfigCacheDir, { recursive: true });
  await fs.writeFile(fontconfigFile, `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>${escapeXmlAttribute(HARMONY_FONT_DIR)}</dir>
  <dir>${escapeXmlAttribute(path.resolve(ROOT, 'src/assets/fonts_original/UD_ShinGo'))}</dir>
  <dir>${escapeXmlAttribute(path.resolve(ROOT, 'src/assets/fonts_original/Harmony'))}</dir>
  <dir>${escapeXmlAttribute(LOCAL_FONT_DIR)}</dir>
  <cachedir>${escapeXmlAttribute(fontconfigCacheDir)}</cachedir>
</fontconfig>
`);

  process.env.FONTCONFIG_FILE = fontconfigFile;
  process.env.FONTCONFIG_PATH = fontconfigDir;

  const sharpModule = await import('sharp');
  sharp = sharpModule.default;
  sharp.concurrency(sharpConcurrency);
}

function getOgTileOffsets() {
  // The window spans three tile widths horizontally and two vertically.
  // One extra candidate per axis handles arbitrary marker-to-tile alignment;
  // the previous ranges added a full empty tile on both sides.
  const offsets = [];
  const xCount = Math.ceil(SAMPLE_IMAGE_WIDTH / TILE_IMAGE_SIZE) + 1;
  const yCount = Math.ceil(SAMPLE_IMAGE_HEIGHT / TILE_IMAGE_SIZE) + 1;
  for (let y = 0; y < yCount; y += 1) {
    for (let x = 0; x < xCount; x += 1) {
      offsets.push([x, y]);
    }
  }
  return offsets;
}

function tileSuffixForTier(tier) {
  const rounded = Math.trunc(tier);
  if (rounded === 0) return '';
  return `_${rounded < 0 ? 'b' : 'l'}${Math.abs(rounded)}`;
}

// Signature calculation already reads the compressed WebPs. Keep these small
// source buffers so workers render the exact bytes that were fingerprinted.
const encodedTiles = new Map();
function readTile(file) {
  if (!encodedTiles.has(file)) {
    encodedTiles.set(file, fs.readFile(file).then(share).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }));
  }
  return encodedTiles.get(file);
}

const regionLabels = new WeakMap();
const labelSignatures = new WeakMap();
const windowSignatures = new WeakMap();
// Several catalog types draw the same main image. Keep the original type in
// document signatures, but bake just one sprite per appearance and tier.
const appearances = new Map();
function artworkPoint(point) {
  const key = JSON.stringify([markerImageKey(point.typeInfo), isFrameless(point.typeInfo)]);
  if (!appearances.has(key)) appearances.set(key, point.typeInfo);
  const typeInfo = appearances.get(key);
  return typeInfo === point.typeInfo ? point : { ...point, typeInfo };
}

function labelRows(point) {
  if (!point.mapLabels) return [];
  if (!regionLabels.has(point.mapLabels)) {
    regionLabels.set(point.mapLabels, point.mapLabels.filter(label => label.type === 'site')
      .map(({ point, text }) => ({ point, text })));
  }
  return regionLabels.get(point.mapLabels);
}

export async function buildOgSignature(point, sharedFingerprints) {
  const { window } = pointWindow(point);
  if (!windowSignatures.has(window)) {
    const paths = [...window.main, ...window.floor].map(tile => tile.input);
    windowSignatures.set(window, collectFingerprints(paths, readTile).then(fingerprints => ({
      files: Object.fromEntries(paths.entries()), fingerprints,
    })));
  }
  const tileInputs = await windowSignatures.get(window);
  const labels = labelRows(point);
  if (!labelSignatures.has(labels)) labelSignatures.set(labels, hashSignature(labels));
  return hashSignature({
    version: OG_RENDER_SIGNATURE_VERSION,
    recipe: OG_RENDER_RECIPE,
    legacy: useLegacyOgPipeline,
    target: buildTarget,
    locale: defaultLocale,
    langKey,
    htmlLang,
    mode: 'rendered',
    point: {
      token: point.token,
      markerId: point.marker.id,
      markerTier: point.marker.tier,
      position: point.marker.pos,
      markerType: point.marker.type,
      title: point.title,
      documentTitle: point.documentTitle,
      description: point.description,
      regionKey: point.regionKey,
      regionCoordZoom: point.region.coordZoom,
      typeKey: point.typeInfo.key,
      typeIcon: point.typeInfo.icon ?? null,
      noFrame: Boolean(point.typeInfo.noFrame),
      place: point.place,
      labels: labelSignatures.get(labels),
    },
    tiles: tileInputs.files,
    fingerprints: {
      shared: sharedFingerprints,
      artwork: await markerSignature(point),
      tiles: tileInputs.fingerprints,
    },
  });
}

export async function buildFallbackOgSignature(point, sharedFingerprints) {
  return hashSignature({
    version: OG_RENDER_SIGNATURE_VERSION,
    recipe: OG_RENDER_RECIPE,
    legacy: useLegacyOgPipeline,
    target: buildTarget,
    locale: defaultLocale,
    langKey,
    htmlLang,
    mode: 'fallback',
    point: {
      token: point.token,
      markerId: point.marker.id,
      markerTier: point.marker.tier,
      position: point.marker.pos,
      markerType: point.marker.type,
      title: point.title,
      documentTitle: point.documentTitle,
      description: point.description,
      regionKey: point.regionKey,
      regionCoordZoom: point.region.coordZoom,
      typeKey: point.typeInfo.key,
      typeIcon: point.typeInfo.icon ?? null,
      noFrame: Boolean(point.typeInfo.noFrame),
      place: point.place,
    },
    fingerprints: {
      shared: sharedFingerprints,
      artwork: await markerSignature(point),
    },
  });
}

function svgFontFaceIfExists(name, file, weight = 400) {
  if (!fsSync.existsSync(file)) return '';
  const ext = path.extname(file).toLowerCase();
  const format = ext === '.otf' ? 'opentype' : 'truetype';
  return `@font-face{font-family:'${name}';src:url('${pathToFileURL(file).href}') format('${format}');font-weight:${weight};font-style:normal;}`;
}

function createMapPatternBackground() {
  return cachedRender('pattern:work', renderMapPatternBackground);
}

function createMapPatternRaw() {
  return cachedRender('pattern:work:raw', async () =>
    toRaw(sharp(await createMapPatternBackground())));
}

async function renderMapPatternBackground() {
  const patternTileSize = 100;
  const patternSvg = await fs.readFile(MAP_PATTERN_FILE);
  const patternTile = await sharp({
    create: {
      width: patternTileSize,
      height: patternTileSize,
      channels: 4,
      background: { r: 17, g: 17, b: 17, alpha: 1 },
    },
  })
    .composite([{
      input: await sharp(patternSvg)
        .resize(patternTileSize, patternTileSize, { fit: 'fill' })
        .tint({ r: 51, g: 51, b: 51 })
        .png()
        .toBuffer(),
      left: 0,
      top: 0,
    }])
    .png()
    .toBuffer();

  return sharp({
    create: {
      width: WORK_IMAGE_WIDTH,
      height: WORK_IMAGE_HEIGHT,
      channels: 4,
      background: { r: 17, g: 17, b: 17, alpha: 1 },
    },
  })
    .composite([{ input: patternTile, tile: true, left: 0, top: 0 }])
    .webp({ quality: 82 })
    .toBuffer();
}

function createMapPatternSampleBackground() {
  return cachedRender('pattern:sample', renderMapPatternSampleBackground);
}

function createMapPatternSampleRaw() {
  return cachedRender('pattern:sample:raw', async () =>
    toRaw(sharp(await createMapPatternSampleBackground())));
}

async function renderMapPatternSampleBackground() {
  const patternTileSize = 100;
  const patternSvg = await fs.readFile(MAP_PATTERN_FILE);
  const patternTile = await sharp({
    create: {
      width: patternTileSize,
      height: patternTileSize,
      channels: 4,
      background: { r: 17, g: 17, b: 17, alpha: 1 },
    },
  })
    .composite([{
      input: await sharp(patternSvg)
        .resize(patternTileSize, patternTileSize, { fit: 'fill' })
        .tint({ r: 51, g: 51, b: 51 })
        .png()
        .toBuffer(),
      left: 0,
      top: 0,
    }])
    .png()
    .toBuffer();

  return sharp({
    create: {
      width: SAMPLE_IMAGE_WIDTH,
      height: SAMPLE_IMAGE_HEIGHT,
      channels: 4,
      background: { r: 17, g: 17, b: 17, alpha: 1 },
    },
  })
    .composite([{ input: patternTile, tile: true, left: 0, top: 0 }])
    .webp({ quality: 82 })
    .toBuffer();
}

async function applyWorkMapMask(buffer) {
  return sharp(buffer)
    .composite([{ input: await workMapMaskInput(), left: 0, top: 0 }])
    .jpeg({ quality: 90 })
    .toBuffer();
}

function brandCompositeInput() {
  return cachedRender('brand', renderBrandCompositeInput);
}

async function renderBrandCompositeInput() {
  if (!(await pathExists(OBSERVATOR_LOGO_FILE))) return null;
  const logoHeight = 96;
  const logoInput = await sharp(OBSERVATOR_LOGO_FILE)
    .resize({ height: logoHeight, fit: 'contain' })
    .png()
    .toBuffer();
  const logoMetadata = await sharp(logoInput).metadata();
  const logoWidth = logoMetadata.width ?? logoHeight;
  const gap = 10;
  const textWidth = langKey === 'zh' ? 270 : 410;
  const width = textWidth + gap + logoWidth;
  const height = logoHeight;
  const titleFontFamily = langKey === 'zh' ? 'UDShinGo_HK_DB' : 'Coinbase Display';
  const titleFontSize = langKey === 'zh' ? 43 : 38;
  const titleY = langKey === 'zh' ? 84 : 82;
  const poweredBoxWidth = 156;
  const poweredX = width - logoWidth - gap - poweredBoxWidth;
  const poweredCenterX = poweredX + poweredBoxWidth / 2;
  const titleAnchorX = width - logoWidth - gap + (langKey === 'zh' ? 3 : 2);
  const svg = Buffer.from(`
    <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <style>
          ${svgFontFaceIfExists('Coinbase Display', COINBASE_DISPLAY_FONT_FILE, 400)}
          ${svgFontFaceIfExists('UDShinGo_HK_DB', UDSHINGO_HK_DB_FONT_FILE, 700)}
          ${svgFontFaceIfExists('Zilla Slab Highlight', ZILLA_SLAB_HIGHLIGHT_FONT_FILE, 700)}
          ${svgFontFaceIfExists('Novecento slab', NOVECENTO_SLAB_BOLD_FONT_FILE, 700)}
          .powered {
            font-family: 'Zilla Slab Highlight', 'Novecento slab', serif;
            font-size: 25px;
            font-weight: 700;
            letter-spacing: 0.2px;
          }
          .title {
            font-family: '${titleFontFamily}', ${langKey === 'zh' ? "'HarmonyOS Sans TC','HarmonyOS Sans SC'" : "'Coinbase Display'"}, sans-serif;
            font-size: ${titleFontSize}px;
            font-weight: ${langKey === 'zh' ? 700 : 400};
            filter: url(#titleShadow);
            letter-spacing: -0.02em;
            font-feature-settings: "ss01" 1, "ss02" 1;
          }
        </style>
        <filter id="titleShadow" x="-35%" y="-90%" width="170%" height="290%">
          <feDropShadow dx="0" dy="3" stdDeviation="2.2" flood-color="#000000" flood-opacity="0.95"/>
          <feDropShadow dx="0" dy="0" stdDeviation="2" flood-color="#000000" flood-opacity="0.9"/>
          <feDropShadow dx="1" dy="1" stdDeviation="1.1" flood-color="#000000" flood-opacity="0.85"/>
        </filter>
      </defs>
      <text class="powered" x="${poweredCenterX - 4}" y="37" text-anchor="middle" fill="rgb(248,248,248)" xml:space="preserve">&#8201;POWERED&#8201;BY&#8201;</text>
      ${langKey === 'zh'
        ? `<text class="title" x="${titleAnchorX}" y="${titleY}" text-anchor="end">
            <tspan fill="rgb(248,248,248)">終末地</tspan><tspan fill="rgb(255,196,40)">地圖集</tspan>
          </text>`
        : `<text class="title" x="${titleAnchorX}" y="${titleY}" text-anchor="end" fill="rgb(248,248,248)">Open Endfield Map</text>`}
    </svg>
  `);
  const textInput = await sharp(svg).png().toBuffer();
  const input = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      { input: textInput, left: 0, top: 0 },
      { input: logoInput, left: width - logoWidth, top: 0 },
    ])
    .png()
    .toBuffer();
  return {
    input,
    left: IMAGE_WIDTH - width - 48,
    top: IMAGE_HEIGHT - height - 36,
  };
}

function markerToTileImagePixel(marker, region, tileZoom) {
  const coordZoomPixel = markerToPixel(marker, region);
  const leafletScale = 2 ** (region.coordZoom - tileZoom);
  const tileImageScale = TILE_IMAGE_SIZE / LEAFLET_TILE_SIZE;
  return {
    x: (coordZoomPixel.x / leafletScale) * tileImageScale,
    y: (coordZoomPixel.y / leafletScale) * tileImageScale,
  };
}

const tileCoverage = JSON.parse(await fs.readFile(new URL('../../src/data/map/tileCoverage.json', import.meta.url), 'utf8'));

const tileZooms = new Map();
function getOgTileZoom(point) {
  const suffix = tileSuffixForTier(point.marker.tier);
  const key = point.regionKey + ':' + suffix;
  if (!tileZooms.has(key)) tileZooms.set(key, selectTileZoom({ zooms: tileCoverage.regions[point.regionKey] }, suffix));
  const level = tileZooms.get(key);
  // A marker crop only shows a few buildings. Frame the region at the base
  // level and move one level closer for an individual area.
  return point.overview ? Math.min(level, point.id.startsWith('sub-') ? 1 : 0) : level;
}

// Cache finished native tiles rather than decoding and resizing each whole
// viewport. Even adjoining translucent tiles share the same integer edge.
const scaledTiles = new Map();
const outputTileSize = TILE_IMAGE_SIZE * SAMPLE_TO_WORK_SCALE;
function scaledTile(file, dim) {
  const key = dim ? file + ':dim' : file;
  let pending = scaledTiles.get(key);
  if (pending) scaledTiles.delete(key);
  else if (dim) {
    pending = scaledTile(file, false).then(tile => {
      const input = Buffer.from(tile.input);
      for (let i = 0; i < input.length; i += tile.raw.channels) {
        input[i] >>= 1;
        input[i + 1] >>= 1;
        input[i + 2] >>= 1;
      }
      return { input, raw: tile.raw };
    });
  } else pending = readScaledTile(file, outputTileSize, sharp);
  scaledTiles.set(key, pending);
  if (scaledTiles.size > 96) scaledTiles.delete(scaledTiles.keys().next().value);
  return pending;
}

const tileOffsets = getOgTileOffsets();

const windows = new Map();

function pointWindow(point) {
  const tileZoom = getOgTileZoom(point);
  const centerPixel = markerToTileImagePixel(point.marker, point.region, tileZoom);
  const x = Math.floor((centerPixel.x - SAMPLE_IMAGE_WIDTH / 2) / TILE_IMAGE_SIZE);
  const y = Math.floor((centerPixel.y - SAMPLE_IMAGE_HEIGHT / 2) / TILE_IMAGE_SIZE);
  const key = JSON.stringify([point.regionKey, tileZoom, point.marker.tier, x, y]);
  if (!windows.has(key)) {
    const directory = path.join(CLIPS_DIR, point.regionKey, String(tileZoom));
    const tiles = suffix => tileOffsets.map(([dx, dy]) => ({
      input: path.join(directory, (x + dx) + '_' + (y + dy) + suffix + '.webp'),
      x: (x + dx) * TILE_IMAGE_SIZE, y: (y + dy) * TILE_IMAGE_SIZE,
    }));
    windows.set(key, { main: tiles(''), floor: point.marker.tier ? tiles(tileSuffixForTier(point.marker.tier)) : [] });
  }
  return { tileZoom, centerPixel, window: windows.get(key) };
}

function tileLayers(point) {
  const { tileZoom, centerPixel, window } = pointWindow(point);
  const place = tile => ({ input: tile.input,
    left: Math.round(SAMPLE_IMAGE_WIDTH / 2 + tile.x - centerPixel.x),
    top: Math.round(SAMPLE_IMAGE_HEIGHT / 2 + tile.y - centerPixel.y) });
  return { tileZoom, centerPixel, main: window.main.map(place), floor: window.floor.map(place) };
}

async function existingTiles(tiles) {
  const present = await Promise.all(tiles.map(tile => cachedPathExists(tile.input)));
  return tiles.filter((_, index) => present[index]);
}

const decodedOverlays = new WeakMap();
function decodeOverlay({input, left, top}) {
  let layer = decodedOverlays.get(input);
  if (!layer) {
    layer = toRaw(sharp(input).ensureAlpha()).then(image => ({ input: image.data, raw: rawOptions(image) }));
    decodedOverlays.set(input, layer);
  }
  return layer.then(data => ({ ...data, left, top }));
}

function overlays(point, centerPixel, tileZoom) {
  const inputs = [];
  function place(key, x, y) {
    const { input, width, height } = getSprite(key);
    const left = x - width / 2, top = y - height / 2;
    if (left < IMAGE_WIDTH && top < IMAGE_HEIGHT && left + width > 0 && top + height > 0) {
      inputs.push({ input, left, top });
    }
  }
  // Region cards are map crops. They do not wear a point marker.
  if (!point.overview) place(markerKey(artworkPoint(point)), IMAGE_WIDTH / 2, IMAGE_HEIGHT / 2);
  if (centerPixel) {
    // The web map projects in subpixel space. Round only at the output raster.
    const tileRatio = TILE_IMAGE_SIZE / LEAFLET_TILE_SIZE;
    const zoomScale = 2 ** (tileZoom - point.region.coordZoom);
    for (const { point: [x, y], text } of labelRows(point)) {
      place(labelKey(text),
        Math.round(IMAGE_WIDTH / 2 + OG_PIXEL_RATIO * (x * zoomScale - centerPixel.x / tileRatio)),
        Math.round(IMAGE_HEIGHT / 2 + OG_PIXEL_RATIO * (y * zoomScale - centerPixel.y / tileRatio)));
    }
  }
  return inputs;
}

async function generateLegacyOgImage(point) {
  const { tileZoom, centerPixel, main, floor } = tileLayers(point);
  const [mainTileComposites, layerTileComposites] = await Promise.all([existingTiles(main), existingTiles(floor)]);

  const mapTileComposites = floor.length
    ? [{
        input: await sharp({
          create: {
            width: SAMPLE_IMAGE_WIDTH,
            height: SAMPLE_IMAGE_HEIGHT,
            channels: 4,
            background: { r: 0, g: 0, b: 0, alpha: 0 },
          },
        })
          .composite(mainTileComposites)
          .modulate({ brightness: 0.5 })
          .png()
          .toBuffer(),
        left: 0,
        top: 0,
      }, ...layerTileComposites]
    : mainTileComposites;

  const sampleBackgroundBuffer = await sharp(await createMapPatternSampleBackground())
    .composite(mapTileComposites)
    .jpeg({ quality: 90 })
    .toBuffer();
  const workBackgroundBuffer = await sharp(sampleBackgroundBuffer)
    .resize(WORK_IMAGE_WIDTH, WORK_IMAGE_HEIGHT, { fit: 'fill' })
    .jpeg({ quality: 90 })
    .toBuffer();
  const logoInput = await brandCompositeInput();
  const inputs = overlays(point, centerPixel, tileZoom);
  const maskedWorkBuffer = await applyWorkMapMask(workBackgroundBuffer);
  const croppedBuffer = await sharp(maskedWorkBuffer)
    .composite(inputs)
    .extract({
      left: 0,
      top: WORK_IMAGE_CROP_TOP,
      width: IMAGE_WIDTH,
      height: IMAGE_HEIGHT,
    })
    .jpeg({ quality: 90 })
    .toBuffer();
  return writeJpeg(sharp(croppedBuffer).composite(logoInput ? [logoInput] : []), point.ogImagePath, compactOg);
}

async function generateLegacyFallbackOgImage(point) {
  const logoInput = await brandCompositeInput();
  const inputs = overlays(point);
  const maskedWorkBuffer = await applyWorkMapMask(await createMapPatternBackground());
  const croppedBackground = await sharp(maskedWorkBuffer)
    .composite(inputs)
    .extract({
      left: 0,
      top: WORK_IMAGE_CROP_TOP,
      width: IMAGE_WIDTH,
      height: IMAGE_HEIGHT,
    })
    .jpeg({ quality: 90 })
    .toBuffer();
  return writeJpeg(sharp(croppedBackground).composite(logoInput ? [logoInput] : []), point.ogImagePath, compactOg);
}

export async function buildOverviewSignature(point, sharedFingerprints) {
  const { window } = pointWindow(point);
  if (!windowSignatures.has(window)) {
    const paths = [...window.main, ...window.floor].map(tile => tile.input);
    windowSignatures.set(window, collectFingerprints(paths, readTile).then(fingerprints => ({
      files: Object.fromEntries(paths.entries()), fingerprints,
    })));
  }
  const tileInputs = await windowSignatures.get(window);
  return hashSignature({
    version: OG_RENDER_SIGNATURE_VERSION,
    recipe: OG_RENDER_RECIPE,
    target: buildTarget,
    mode: 'overview',
    point: {
      id: point.id,
      position: point.marker.pos,
      regionKey: point.regionKey,
      regionCoordZoom: point.region.coordZoom,
    },
    tiles: tileInputs.files,
    fingerprints: {
      shared: sharedFingerprints,
      tiles: tileInputs.fingerprints,
    },
  });
}

export async function generateOverviewImage(point) {
  if (!sharp) await configureSharpFonts();
  return renderOgImage({ ...point, overview: true, mapLabels: point.mapLabels ?? [] }, Promise.resolve());
}

export async function generateOgImage(point) {
  await prepareArtwork([artworkPoint(point)], labelRows, sharp);
  return renderOgImage(point);
}

async function frameBackground() {
  const crop = { left: 0, top: WORK_IMAGE_CROP_TOP, width: IMAGE_WIDTH, height: IMAGE_HEIGHT };
  const background = await cachedRender('pattern:og', async () => toRaw(sharpFromRaw(await createMapPatternSampleRaw())
    .removeAlpha().resize(WORK_IMAGE_WIDTH, WORK_IMAGE_HEIGHT, { fit: 'fill' }).extract(crop)));
  const mask = await cachedRender('mask:cropped', async () =>
    sharp(await workMapMaskInput()).extract(crop).extractChannel('alpha').raw().toBuffer());
  return { background, mask };
}

async function frameLayers(point, withSources = false) {
  const { tileZoom, centerPixel, main, floor } = tileLayers(point);
  const tiles = await Promise.all([...main, ...floor].map(async (tile, index) => {
    const left = Math.round(tile.left * SAMPLE_TO_WORK_SCALE);
    const top = Math.round(tile.top * SAMPLE_TO_WORK_SCALE) - WORK_IMAGE_CROP_TOP;
    if (left >= IMAGE_WIDTH || top >= IMAGE_HEIGHT || left + outputTileSize <= 0 || top + outputTileSize <= 0) return;
    const source = withSources ? await readTile(tile.input) : undefined;
    if (withSources ? !source : !await cachedPathExists(tile.input)) return;
    return { file: tile.input, source, dim: floor.length > 0 && index < main.length, left, top };
  }));
  const inputs = overlays(point, centerPixel, tileZoom);
  const logo = await brandCompositeInput();
  if (logo) inputs.push(logo);
  return { tiles: tiles.filter(Boolean), overlays: inputs };
}

const freeFrames = [];

async function renderOgImage(point, artworkReady) {
  await artworkReady;
  if (useLegacyOgPipeline) return generateLegacyOgImage(point);
  const { background, mask } = await frameBackground();
  const scene = await frameLayers(point);
  const tiles = await Promise.all(scene.tiles.map(async tile => ({ ...tile, ...await scaledTile(tile.file, tile.dim) })));
  const top = await Promise.all(scene.overlays.map(decodeOverlay));
  const frame = freeFrames.pop() ?? Buffer.allocUnsafe(background.data.length);
  background.data.copy(frame);
  for (const tile of tiles) if (tile) blit(frame, IMAGE_WIDTH, IMAGE_HEIGHT, tile);
  darken(frame, mask);
  for (const overlay of top) {
    blit(frame, IMAGE_WIDTH, IMAGE_HEIGHT, overlay);
  }
  try {
    return await writeJpeg(sharp(frame, { raw: rawOptions(background) }), point.ogImagePath, compactOg);
  } finally {
    if (freeFrames.length < seoOgConcurrency) freeFrames.push(frame);
  }
}

const noLabels = [];
export function generateFallbackOgImage(point) {
  return renderFallbackOgImage(point, prepareArtwork([artworkPoint(point)], () => noLabels, sharp));
}

async function renderFallbackOgImage(point, artworkReady) {
  await artworkReady;
  if (useLegacyOgPipeline) return generateLegacyFallbackOgImage(point);

  const logoInput = await brandCompositeInput();
  const inputs = overlays(point);
  const workPattern = await createMapPatternRaw();
  const maskedWork = await toRaw(sharpFromRaw(workPattern)
    .composite([{ input: await workMapMaskInput(), left: 0, top: 0 }])
  );
  const pipeline = sharpFromRaw(maskedWork)
    .extract({ left: 0, top: WORK_IMAGE_CROP_TOP, width: IMAGE_WIDTH, height: IMAGE_HEIGHT })
    .composite(logoInput ? [...inputs, logoInput] : inputs);
  return writeJpeg(pipeline, point.ogImagePath, compactOg);
}

const useFrameWorkers = (points, fallback) => points.length >= 128 && !fallback && !useLegacyOgPipeline;

export async function prepareOgBatch(points, fallback = false) {
  const [, nativePath] = await Promise.all([
    prepareArtwork(points.map(artworkPoint), fallback ? () => noLabels : labelRows, sharp),
    useFrameWorkers(points, fallback) ? nativeRenderer() : null,
  ]);
  return { nativePath };
}

export async function generateOgImagesInParallel(points, onGenerated, { fallback = false, prepared, repack } = {}) {
  if (points.length === 0) return;

  const total = points.length;
  let completed = 0;
  const generated = async (point, digest) => {
    const count = ++completed;
    if (count === total || count % 250 === 0) console.log(`[seo] generated ${count}/${total} point images`);
    await onGenerated?.(point, count, digest);
  };
  if (repack?.size) {
    const nativePath = await nativeRenderer();
    if (nativePath) {
      const retries = await renderBatches(points.filter(point => repack.has(point.token)), seoOgConcurrency, {
        nativePath, repack: true, width: IMAGE_WIDTH, height: IMAGE_HEIGHT,
      }, point => ({ file: point.ogImagePath, digest: repack.get(point.token) }), generated);
      points = [...points.filter(point => !repack.has(point.token)), ...retries];
      if (!points.length) return;
    }
  }
  // Group nearby tiles across floors. Reuse surface and dimmed pixels while the
  // small spatial block stays in a worker's cache.
  const ordered = fallback ? points : points.map(point => {
    const scale = 2 ** getOgTileZoom(point) / (4 * LEAFLET_TILE_SIZE);
    return { point, row: Math.floor(-point.marker.pos[0] * scale), col: Math.floor(point.marker.pos[1] * scale) };
  }).sort((a, b) => a.point.regionKey.localeCompare(b.point.regionKey)
    || a.row - b.row || a.col - b.col || a.point.marker.tier - b.point.marker.tier
    || a.point.marker.pos[1] - b.point.marker.pos[1]).map(entry => entry.point);
  const workerCount = Math.min(seoOgConcurrency, points.length);
  let nextIndex = 0;

  console.log(`[seo] generating point images in parallel: concurrency=${workerCount}`);

  const artworkReady = prepared ?? prepareOgBatch(points, fallback);
  const render = fallback ? renderFallbackOgImage : renderOgImage;
  if (useFrameWorkers(points, fallback)) {
    const [{ background, mask }, { nativePath }] = await Promise.all([frameBackground(), artworkReady]);
    console.log('[seo] frame encoder:', nativePath ? 'native' : 'Sharp', compactOg ? '(compact)' : '(fast)');
    return renderBatches(ordered, workerCount, {
      background: share(background.data), mask: share(mask), width: IMAGE_WIDTH, height: IMAGE_HEIGHT,
      nativePath, tileSize: outputTileSize, compact: compactOg, sharpConcurrency,
    }, async point => {
      const scene = await frameLayers(point, true);
      const overlays = await Promise.all(scene.overlays.map(async entry => {
        const layer = await decodeOverlay(entry);
        return { ...layer, input: share(layer.input) };
      }));
      return { file: point.ogImagePath, tiles: scene.tiles, overlays };
    }, generated);
  }
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < points.length) {
      const point = ordered[nextIndex];
      nextIndex += 1;
      const digest = await render(point, artworkReady);
      await generated(point, digest);
    }
  });

  await Promise.all([artworkReady, ...workers]);
}

export function reusableJpeg(previous, signature) {
  return compactOg && !shouldForceImages && !shouldForceAllImages &&
    previous?.signature === signature && !previous.compact ? previous.jpegDigest : undefined;
}

export async function buildOgWorklist(points, sharedOgFingerprints, previousOgState) {
  const worklist = [];
  const repack = new Map();
  const nextState = {
    version: SEO_STATE_VERSION,
    fingerprintVersion: FILE_FINGERPRINT_VERSION,
    renderVersion: OG_RENDER_SIGNATURE_VERSION,
    entries: {},
  };
  // Bound open files while allowing independent fingerprints to overlap.
  for (let i = 0; i < points.length; i += 32) {
    const batch = points.slice(i, i + 32);
    const entries = await Promise.all(batch.map(async point => {
      const signature = await buildOgSignature(point, sharedOgFingerprints);
      const previous = previousOgState.entries?.[point.token];
      const fresh = previous?.signature === signature;
      const digest = reusableJpeg(previous, signature);
      if (digest) repack.set(point.token, digest);
      const render = shouldForceImages || shouldForceAllImages || !fresh ||
        (compactOg && !previous?.compact) || !await pathExists(point.ogImagePath);
      // Refresh only records what is already on disk; it never upgrades a JPEG's encoding.
      const keepCompact = fresh && previous?.compact;
      const compact = render && !shouldRefreshOgStateOnly ? compactOg : keepCompact;
      const entry = compact ? { signature, compact: true } : { signature };
      if (fresh && (!render || shouldRefreshOgStateOnly) && previous.jpegDigest) entry.jpegDigest = previous.jpegDigest;
      return { point, render, entry };
    }));
    for (const { point, entry, render } of entries) {
      nextState.entries[point.token] = entry;
      if (render) worklist.push(point);
    }
  }
  return { worklist, nextState, repack };
}
