import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT, defaultLocale, OG_PIXEL_RATIO, OG_RENDER_SIGNATURE_VERSION } from './config.mjs';
import { fileFingerprint, collectFingerprints, hashSignature } from './state.mjs';
import { isFrameless, itemIconGroup, markerImageKey } from '../../src/services/assets/markerKeys.js';

const directory = path.join(ROOT, '.cache/seo/artwork');
const sprites = new Map();
const signatures = new Map();
let shared;

export const labelKey = text => 'label:' + text;
export const markerKey = ({ typeInfo, marker }) => typeInfo.key + ':' + marker.tier;

function sharedSignature() {
  // These are the same styles, painter, and font files consumed by artwork-page.
  return shared ??= (async () => {
    const files = [
      'scripts/seo/artwork-page.js', 'scripts/seo/artwork.mjs', 'scripts/fonts/vite-plugin.mjs',
      'src/pages/map/Label.module.scss', 'src/pages/map/labelElement.ts', 'src/lib/i18n/ruby.js',
      'src/locale/fontShards.ts', 'src/lib/i18n/lang.ts', 'src/services/assets/resource.ts',
      'src/services/assets/markerKeys.js', 'src/services/map/core/marker/markerIcon.ts',
      'src/services/map/core/marker/marker.module.scss', 'src/services/map/core/canvas/canvasMarkerStyle.ts',
      'src/services/map/core/canvas/canvasMarkerPalette.module.scss', 'src/services/map/core/canvas/canvasMarkerMotion.ts',
      'src/services/map/core/canvas/canvasMarkerPaint.ts',
      'src/styles/palette.scss', 'src/styles/fonts.scss', 'src/styles/global.scss', 'src/styles/size.scss',
      '.cache/font-shards/v1/index.json', 'src/assets/fonts/Harmony/HMSans.woff2',
      ...(await fs.readdir(path.join(ROOT, 'src/assets/fonts/Novecento')))
        .filter(name => name.endsWith('.woff2')).map(name => 'src/assets/fonts/Novecento/' + name),
    ];
    const { devDependencies } = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
    return hashSignature([OG_RENDER_SIGNATURE_VERSION, defaultLocale, OG_PIXEL_RATIO, devDependencies.playwright,
      await collectFingerprints(files.map(file => path.resolve(ROOT, file)))]);
  })();
}

export function markerSignature(point) {
  const key = markerKey(point);
  if (!signatures.has(key)) {
    const type = point.typeInfo;
    const main = markerImageKey(type);
    const file = main && path.join(ROOT, 'src/assets/images', itemIconGroup(main), main + '.webp');
    signatures.set(key, Promise.all([sharedSignature(), fileFingerprint(file)])
      .then(parts => hashSignature([key, isFrameless(type), ...parts])));
  }
  return signatures.get(key);
}

export const getSprite = key => sprites.get(key);

// Bake missing artwork once per batch. Tile decoding can start while Chromium
// prepares the sprites; every frame waits for them before compositing.
export async function prepareArtwork(points, labelsForPoint, sharp) {
  const entries = new Map();
  const seenLabels = new Set();
  for (const point of points) {
    const key = markerKey(point);
    if (!sprites.has(key) && !entries.has(key)) {
      const floor = Math.trunc(point.marker.tier);
      const tier = floor ? (floor < 0 ? 'B' : 'L') + Math.abs(floor) : '';
      entries.set(key, { type: point.typeInfo, tier, signature: markerSignature(point) });
    }
    const labels = labelsForPoint(point);
    if (seenLabels.has(labels)) continue;
    seenLabels.add(labels);
    for (const { text } of labels) {
      const key = labelKey(text);
      if (!sprites.has(key) && !entries.has(key)) entries.set(key, { text });
    }
  }
  if (!entries.size) return;
  const base = await sharedSignature();
  const missing = [];
  function remember(key, input) {
    sprites.set(key, { input, width: input.readUInt32BE(16), height: input.readUInt32BE(20) });
  }
  await fs.mkdir(directory, { recursive: true });
  await Promise.all([...entries].map(async ([key, {signature, ...entry}]) => {
    const file = path.join(directory, (signature ? await signature : hashSignature([base, key])) + '.png');
    if (entry.type && process.env.SEO_MARKER_RASTER_CACHE === '0') {
      missing.push({ key, entry });
      return;
    }
    try {
      remember(key, await fs.readFile(file));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing.push({ key, entry, file });
    }
  }));
  if (!missing.length) return;
  await bakeSheets(missing, sharp, async ({key, file}, bytes) => {
    if (!file) return remember(key, bytes);
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, bytes);
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
    remember(key, bytes);
  });
}

async function bakeSheets(missing, sharp, save) {
  const [{ createServer }, { chromium }, { regionFontStyles }] = await Promise.all([
    import('vite'), import('playwright'), import('../fonts/vite-plugin.mjs'),
  ]);
  const server = await createServer({
    root: ROOT, configFile: false, publicDir: false, appType: 'custom', logLevel: 'error',
    cacheDir: '.cache/seo/artwork-vite', resolve: { alias: { '@': path.join(ROOT, 'src') } },
    css: { postcss: { plugins: [regionFontStyles()] } },
    optimizeDeps: { noDiscovery: true, include: ['accept-language-parser'] },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [{
      name: 'og-artwork',
      configureServer(instance) {
        instance.middlewares.use((req, res, next) => {
          if (req.url.startsWith('/assets/images/')) req.url = '/src' + req.url;
          if (req.url !== '/') return next();
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end('<!doctype html><meta charset="utf-8"><style>html,body{background:transparent!important} *{animation:none!important}</style><body></body>');
        });
      },
    }],
  });
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 600, height: 400 }, deviceScaleFactor: OG_PIXEL_RATIO });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port);
    const manifests = /^(zh|ja)/i.test(defaultLocale)
      ? JSON.parse(await fs.readFile(path.join(ROOT, '.cache/font-shards/v1/index.json'), 'utf8')) : {};
    // Group canvas sprites together so only DOM labels require a screenshot.
    missing.sort((a, b) => Number(!!a.entry.type) - Number(!!b.entry.type));
    for (let i = 0; i < missing.length; i += 96) {
      const batch = missing.slice(i, i + 96);
      const rects = await page.evaluate(async options => {
        const { drawSheet } = await import('/scripts/seo/artwork-page.js');
        return drawSheet(options);
      }, { entries: batch.map(row => row.entry), locale: defaultLocale, manifests });
      const labels = rects.filter(rect => !rect.png);
      let sheet;
      if (labels.length) {
        const height = Math.max(...labels.map(rect => rect.top + rect.height));
        const shot = await page.screenshot({ omitBackground: true, fullPage: true,
          clip: { x: 0, y: 0, width: 600, height } });
        sheet = await sharp(shot).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      }
      await Promise.all(rects.map(async (rect, index) => {
        if (rect.png) return save(batch[index], Buffer.from(rect.png, 'base64'));
        const crop = Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, value * OG_PIXEL_RATIO]));
        const bytes = await sharp(sheet.data, { raw: sheet.info }).extract(crop).png({ compressionLevel: 1 }).toBuffer();
        await save(batch[index], bytes);
      }));
    }
  } finally {
    try { await browser?.close(); } finally { await server.close(); }
  }
}
