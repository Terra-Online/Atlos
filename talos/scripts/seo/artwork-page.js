/* global document, devicePixelRatio, Image, requestAnimationFrame, innerWidth */
// Loaded by Vite only while baking missing OG sprites.
import '@/styles/global.scss';
import { labelElement } from '@/pages/map/labelElement';
import { isFrameless, markerImageKey } from '@/services/assets/markerKeys.js';
import { getItemIconUrl } from '@/services/assets/resource';
import { MarkerMotion } from '@/services/map/core/canvas/canvasMarkerMotion';
import { MarkerPainter } from '@/services/map/core/canvas/canvasMarkerPaint';
import { readMarkerStyles } from '@/services/map/core/canvas/canvasMarkerStyle';
import { getFontRegionForLocale } from '@/lib/i18n/lang';
import { prepareFonts, selectRuns } from '@/locale/fontShards';
import { rubyFontText } from '@/lib/i18n/ruby.js';

export async function drawSheet({ entries, locale, manifests }) {
  document.documentElement.lang = locale;
  document.documentElement.dataset.theme = 'dark';
  const host = document.body;
  host.replaceChildren();
  const region = getFontRegionForLocale(locale);
  const labels = entries.filter(entry => entry.text !== undefined);
  if (region && labels.length) {
    const url = new URL('/.cache/font-shards/v1/' + manifests[region], document.baseURI);
    const response = await fetch(url);
    if (!response.ok) throw new Error('Could not load OG label font manifest ' + url);
    const runs = labels.map(({ text }) => ({ faces: ['h', 'r'], text: rubyFontText(text) }));
    const prepared = await prepareFonts(selectRuns(await response.json(), url.href, runs), 'og');
    for (const font of prepared.fonts) document.fonts.add(font);
    for (const [face, family] of Object.entries(prepared.families)) host.style.setProperty('--font-' + face, '"' + family + '"');
  }

  // Enlarge only OG artwork, keeping map coordinates and line wrapping fixed.
  const scale = 1.08;
  const painter = new MarkerPainter(devicePixelRatio * scale, () => {});
  try {
    readMarkerStyles(painter, host);
    await document.fonts.load(painter.font, 'B1L2');
    const cells = await Promise.all(entries.map(async entry => {
      if (entry.text !== undefined) {
        const cell = document.createElement('div');
        cell.style.cssText = 'position:absolute;top:0;left:0;transform-origin:0 0';
        cell.style.transform = 'scale(' + scale + ')';
        cell.append(labelElement('site', entry.text));
        host.append(cell);
        return cell;
      }

      const art = { image: getItemIconUrl(markerImageKey(entry.type)), subImage: '',
        noFrame: isFrameless(entry.type), tier: entry.tier };
      if (art.image) {
        painter.preload(art.image);
        const image = new Image();
        image.src = art.image;
        await image.decode();
        while (!painter.isReady(art.image)) await new Promise(requestAnimationFrame);
      }
      const motion = new MarkerMotion();
      // Keep the locator outline for framed art and the normal colors of unframed art.
      motion.set({ selected: !art.noFrame, checked: false, offLayer: false, hover: false,
        focus: false, pulsing: false, appearing: false, disappearing: false }, 0, art.noFrame);
      const sprite = painter.sprite(art, motion, 1000);
      // This is already the web painter's finished raster. Center its geographic
      // anchor on integer pixels without screenshotting and decoding it a second time.
      const x = Math.round(sprite.x * painter.ratio), y = Math.round(sprite.y * painter.ratio);
      const canvas = document.createElement('canvas');
      canvas.width = 2 * Math.max(-x, x + sprite.canvas.width);
      canvas.height = 2 * Math.max(-y, y + sprite.canvas.height);
      canvas.getContext('2d').drawImage(sprite.canvas, canvas.width / 2 + x, canvas.height / 2 + y);
      return canvas.toDataURL().split(',')[1];
    }));
    // Trigger layout before waiting for lazily requested CSS fonts.
    void host.offsetHeight;
    await document.fonts.ready;
    let left = 0, top = 0, rowHeight = 0;
    const rects = cells.map(cell => {
      if (typeof cell === 'string') return { png: cell };
      const bounds = cell.firstChild.getBoundingClientRect();
      // Leave room for text shadows and ruby above the CSS line box.
      const padding = 16;
      const width = 2 * (Math.ceil(Math.max(-bounds.left, bounds.right)) + padding);
      const height = 2 * (Math.ceil(Math.max(-bounds.top, bounds.bottom)) + padding);
      if (left + width > innerWidth) { left = 0; top += rowHeight; rowHeight = 0; }
      cell.style.left = (left + width / 2) + 'px';
      cell.style.top = (top + height / 2) + 'px';
      const rect = { left, top, width, height };
      left += width;
      rowHeight = Math.max(rowHeight, height);
      return rect;
    });
    host.style.height = (top + rowHeight) + 'px';
    return rects;
  } finally {
    painter.dispose();
  }
}
