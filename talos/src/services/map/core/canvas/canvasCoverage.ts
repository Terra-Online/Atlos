import type { PaintRect as Rect } from './canvasSpriteBatch';

const CELL = 2;
// The white, fully opaque part of a framed icon is a 14 CSS px disc.
// Reserve a pixel for antialiasing and bilinear texture sampling.
const RADIUS = 13;
// Adjacent quarter-zoom intervals meet at their geometric midpoint.
const BAND = 2 ** (1 / 8);

/**
 * Conservative back-to-front drawing bounds, built front-to-back at the
 * largest scale in a zoom band. All positions refer to the framed icon's
 * center, so every translation cancels. At smaller scales its opaque disc
 * covers MORE cells, while each candidate's extents grow by at most max/min.
 * Only a whole cell contained by one opaque disc can hide earlier pixels.
 */
export class MarkerCoverage {
  readonly min: number;
  readonly max: number;
  private readonly stride: number;
  private readonly words: Uint32Array;

  constructor(scale: number, private left: number, private top: number, right: number, bottom: number) {
    this.min = scale / BAND;
    this.max = scale * BAND;
    // Include the largest sprite overhang at either zoom endpoint.
    this.stride = Math.ceil(((right - left) * this.max + 256) / (CELL * 32));
    const rows = Math.ceil(((bottom - top) * this.max + 256) / CELL);
    const length = this.stride * rows;
    // Maps with far-apart points must not allocate a bitmap spanning the world.
    this.words = new Uint32Array(length <= 1024 * 1024 ? length : 0);
  }

  cover(x: number, y: number): void {
    if (!this.words.length) return;
    const cx = (x - this.left) * this.max + 128, cy = (y - this.top) * this.max + 128;
    const end = Math.floor((cy + RADIUS) / CELL);
    for (let row = Math.ceil((cy - RADIUS) / CELL); row < end; row++) {
      const dy = Math.abs((row + 0.5) * CELL - cy) + CELL / 2;
      const dx = Math.sqrt(RADIUS * RADIUS - dy * dy);
      const from = Math.ceil((cx - dx) / CELL), to = Math.floor((cx + dx) / CELL);
      const base = row * this.stride;
      if (to <= from) continue;
      const a = from >>> 5, b = (to - 1) >>> 5;
      const left = -1 << (from & 31), right = -1 >>> (32 - (to & 31));
      if (a === b) this.words[base + a] |= left & right;
      else {
        this.words[base + a] |= left;
        this.words[base + b] |= right;
      }
    }
  }

  /** Extents are relative to the common body center and straddle both axes. */
  clip(x: number, y: number, rect: Rect): Rect | undefined {
    if (!this.words.length) return rect;
    const cx = (x - this.left) * this.max + 128, cy = (y - this.top) * this.max + 128;
    const q = this.max / this.min;
    const x0 = Math.floor((cx + rect.x * q) / CELL), x1 = Math.floor((cx + (rect.x + rect.width) * q) / CELL);
    const y0 = Math.floor((cy + rect.y * q) / CELL), y1 = Math.floor((cy + (rect.y + rect.height) * q) / CELL);
    let left = x1 + 1, right = -1, top = y1 + 1, bottom = -1;
    const a = x0 >>> 5, b = x1 >>> 5;
    for (let row = y0; row <= y1; row++) {
      const base = row * this.stride;
      for (let word = a; word <= b; word++) {
        let open = ~this.words[base + word];
        if (word === a) open &= -1 << (x0 & 31);
        if (word === b) open &= -1 >>> (31 - (x1 & 31));
        if (!open) continue;
        top = Math.min(top, row); bottom = row;
        left = Math.min(left, word * 32 + 31 - Math.clz32(open & -open));
        right = Math.max(right, word * 32 + 31 - Math.clz32(open));
      }
    }
    if (right < 0) return;
    // Convert back to CSS pixels, rounding outwards at both endpoints.
    const l = left * CELL - cx, r = (right + 1) * CELL - cx;
    const t = top * CELL - cy, btm = (bottom + 1) * CELL - cy;
    const xMin = Math.max(rect.x, Math.floor(Math.min(l, l / q)));
    const xMax = Math.min(rect.x + rect.width, Math.ceil(Math.max(r, r / q)));
    const yMin = Math.max(rect.y, Math.floor(Math.min(t, t / q)));
    const yMax = Math.min(rect.y + rect.height, Math.ceil(Math.max(btm, btm / q)));
    return { x: xMin, y: yMin, width: xMax - xMin, height: yMax - yMin };
  }
}

const body = { x: -38, y: -38, width: 76, height: 96 };
const paired = { ...body, width: 104 };

export interface CoverageInput {
  coordinates: Float64Array;
  opaque: Uint8Array;
}

export interface Coverage {
  cuts: Int8Array;
  retained: number;
}

export function buildCoverage({ coordinates: p, opaque }: CoverageInput, scale: number): Coverage {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < p.length; i += 3) {
    minX = Math.min(minX, p[i]); minY = Math.min(minY, p[i + 1]);
    maxX = Math.max(maxX, p[i]); maxY = Math.max(maxY, p[i + 1]);
  }
  const mask = new MarkerCoverage(scale, minX, minY, maxX, maxY);
  const cuts = new Int8Array(opaque.length * 4);
  let retained = 0;
  for (let i = opaque.length - 1; i >= 0; i--) {
    const x = p[i * 3], y = p[i * 3 + 1];
    const clip = mask.clip(x, y, p[i * 3 + 2] === 66 ? paired : body);
    if (!clip) continue;
    cuts[i * 4] = clip.x; cuts[i * 4 + 1] = clip.y;
    cuts[i * 4 + 2] = clip.x + clip.width; cuts[i * 4 + 3] = clip.y + clip.height;
    retained++;
    if (opaque[i]) mask.cover(x, y);
  }
  return { cuts, retained };
}
