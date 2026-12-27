import type { PaintRect as Rect } from './canvasSpriteBatch';

export const intersects = (a: Rect, b: Rect) => a.x < b.x + b.width && a.x + a.width > b.x
  && a.y < b.y + b.height && a.y + a.height > b.y;

export function envelope(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y };
}

const area = (rect: Rect) => rect.width * rect.height;

/** A growing lasso usually sweeps an L, leaving a large unchanged interior.
 * Try one cut between its columns. Exact envelopes still cover every pixel
 * if another animation appends damage out of order. */
function splitSweep(dirty: Rect[], all: Rect): Rect[] | undefined {
  const suffix: Rect[] = [];
  let right = dirty[dirty.length - 1];
  for (let i = dirty.length - 2; i >= 0; --i) {
    suffix[i] = right;
    right = envelope(dirty[i], right);
  }
  let cost = area(all) * .8, left = dirty[0];
  let best: Rect[] | undefined;
  for (let i = 0; i < suffix.length; ++i) {
    if (i) left = envelope(left, dirty[i]);
    const next = area(left) + area(suffix[i]);
    if (next < cost) { cost = next; best = [left, suffix[i]]; }
  }
  return best;
}

/** Sparse, distant animations should not pay for every pixel between them.
 * Each extra region costs another draw and copy. Bound that overhead, and
 * keep the linear bounding-box path for a lasso or large cluster transition. */
export function damageRegions(dirty: Rect[], width: number, height: number, sweep = false): Rect[] {
  const regions: Rect[] = [];
  let left = width, top = height, right = 0, bottom = 0;
  for (const rect of dirty) {
    const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
    const r = Math.min(width, rect.x + rect.width), b = Math.min(height, rect.y + rect.height);
    if (r <= x || b <= y) continue;
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, r); bottom = Math.max(bottom, b);
    if (dirty.length > 16 || regions.length > 4) continue;
    let part = { x: Math.floor(x), y: Math.floor(y),
      width: Math.ceil(r) - Math.floor(x) + 2, height: Math.ceil(b) - Math.floor(y) + 2 };
    for (let i = 0; i < regions.length;) {
      const other = regions[i], union = envelope(part, other);
      if (!intersects(part, other) && area(union) > 1.5 * (area(part) + area(other))) { i++; continue; }
      part = union; regions.splice(i, 1); i = 0;
    }
    regions.push(part);
  }
  if (right <= left || bottom <= top) return [];
  const all = { x: Math.floor(left), y: Math.floor(top),
    width: Math.ceil(right) - Math.floor(left) + 2, height: Math.ceil(bottom) - Math.floor(top) + 2 };
  if (regions.length >= 2 && regions.length <= 4
    && regions.reduce((total, rect) => total + area(rect), 0) * 2 < area(all)) return regions;
  if (sweep && dirty.length > 1 && dirty.length <= 16 && area(all) > width * height * .2) {
    const parts = splitSweep(dirty, all);
    if (parts) return parts;
  }
  return [all];
}
