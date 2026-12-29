import { circle, distance, ellipse, polygon, roundedRect, roundedRectDistance } from './canvasHitGeometry';
import { companionHits, framelessHits } from './canvasHitAtlas';
import { markerFrameRadius, type MarkerArt, type MarkerPainter } from './canvasMarkerPaint';

type Shape = ReturnType<typeof circle>;
type Parts = Pick<MarkerPainter, 'companionBounds' | 'countBadge' | 'tierBadge'>;

export const DESKTOP_HIT_PADDING = 1.75;
export const TOUCH_HIT_PADDING = 5;
const atlasPadding = DESKTOP_HIT_PADDING;
const unknownBody = roundedRect(-17, -17, 34, 34, 8);
const arrow = polygon([[-5, 18], [5, 18], [0, 25]]);
const frame = circle(0, 0, markerFrameRadius(false));
const progressFrame = circle(0, 0, markerFrameRadius(true));
const cache = new WeakMap<MarkerArt, { body?: Shape; companion?: Shape }>();

function assetKey(url: string): string {
  const path = url.split(/[?#]/, 1)[0];
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
}

function shapes(art: MarkerArt) {
  let hit = cache.get(art);
  if (!hit) {
    hit = { body: art.noFrame
      ? art.image ? framelessHits.get(assetKey(art.image)) ?? unknownBody : undefined
      : art.progress ? progressFrame : frame,
    companion: companionHits.get(assetKey(art.subImage)) };
    cache.set(art, hit);
  }
  return hit;
}

export function markerHitDistance(parts: Parts, art: MarkerArt, x: number, y: number, selected: number, tolerance: number): number {
  const { body, companion } = shapes(art);
  let d = body ? distance(body, x, y, tolerance) + (art.noFrame ? atlasPadding : 0) : Infinity;
  if (d <= 0) return d;
  if (!art.noFrame) {
    const turn = art.subImage ? selected * Math.PI / 2 : 0;
    const cos = Math.cos(turn), sin = Math.sin(turn);
    const ax = x * cos - y * sin, ay = x * sin + y * cos - (art.subImage ? 0 : 2 * selected);
    d = Math.min(d, distance(arrow, ax, ay, tolerance));
    if (d <= 0) return d;
  }
  const count = parts.countBadge(art), tier = parts.tierBadge(art);
  if (count) d = Math.min(d, roundedRectDistance(x, y, count.x, count.y, count.width, count.height, count.height / 2));
  if (tier) d = Math.min(d, roundedRectDistance(x, y, tier.x, tier.y, tier.width, tier.height, tier.height / 2));
  // The secondary symbol is an independent target, and only exists once its
  // artwork actually has drawable bounds. Never bridge the inter-icon gap.
  if (d > 0 && art.subImage && x >= 18 - tolerance) {
    const rect = parts.companionBounds(art);
    if (rect) {
      const secondary = companion ?? ellipse(rect.x + rect.width / 2, rect.y + rect.height / 2,
        Math.min(10, rect.width / 2), Math.min(11, rect.height / 2));
      d = Math.min(d, distance(secondary, x, y, tolerance) + (companion ? atlasPadding : 0));
    }
  }
  return d;
}
