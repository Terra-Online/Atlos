import { MarkerMasks } from './canvasMarkerMasks';
import type { MarkerArt, MarkerPainter, Sprite } from './canvasMarkerPaint';
import type { MarkerMotion } from './canvasMarkerMotion';
import type { CanvasSpriteBatch } from './canvasSpriteBatch';

interface Style {
  id: number;
  art: MarkerArt;
  motion: MarkerMotion;
  users: number;
  settled?: boolean;
  back?: Sprite;
  front?: Sprite;
  group: Map<number | MarkerMotion, Style>;
  key: number | MarkerMotion;
}

export const STYLE_COLUMNS = 64;
// RGBA texels in order: back, front, opacity and filters, bounds, labels.
export const STYLE_TEXELS = 5;
const VALUES = STYLE_TEXELS * 4;

/**
 * A drag starts a cohort of animation channels per input frame. The painter
 * can draw their frames, arrows and badges once even when every point has a
 * different image. The two layers bracket the image in authored paint order.
 */
export class MarkerMaterials {
  // The original painter relies on Canvas2D filters. A WebGL renderer must
  // not introduce inversion or grayscale when switching from a canvas that
  // ignores those filters, e.g. on WebKit without Canvas2D filter support.
  private readonly filters = 'filter' in CanvasRenderingContext2D.prototype;
  private groups = new Map<string, Style['group']>();
  private groupByArt = new WeakMap<MarkerArt, Style['group']>();
  private slots: (Style | undefined)[] = [];
  private free: number[] = [];
  private changed = new Set<Style>();
  private labels = new Map<Style['group'], Map<number, Sprite>>();
  private data: Float32Array;
  animated = false;
  readonly masks: MarkerMasks;
  readonly texture: WebGLTexture;
  constructor(private gl: WebGL2RenderingContext, private batch: CanvasSpriteBatch, private painter: MarkerPainter, capacity: number) {
    // Every instance has exactly one slot, even during an interrupted lasso.
    // Allocate just the GPU range up front. CPU upload storage grows by row.
    const height = Math.ceil(capacity / STYLE_COLUMNS);
    if (height > gl.getParameter(gl.MAX_TEXTURE_SIZE)) throw new Error('Marker style texture exceeds device limits');
    this.data = new Float32Array(STYLE_COLUMNS * VALUES);
    this.masks = new MarkerMasks(gl, painter, capacity);
    this.texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, STYLE_COLUMNS * STYLE_TEXELS, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  assign(art: MarkerArt, motion: MarkerMotion, now: number, previous?: number): number {
    const old = previous === undefined ? undefined : this.slots[previous];
    let group = old?.group ?? this.groupByArt.get(art);
    if (!group) {
      const name = JSON.stringify([art.noFrame, art.subImage, art.tier, art.count, art.progress, art.progressShape]);
      group = this.groups.get(name) ?? new Map<number | MarkerMotion, Style>();
      this.groups.set(name, group);
      this.groupByArt.set(art, group);
    }
    const key = motion.active(now) ? motion : motion.flags;
    let style = group.get(key);
    if (old) {
      if (style === old) return old.id;
      if (!--old.users) this.release(old);
    }
    if (!style) {
      const id = this.free.pop() ?? this.slots.length;
      if (id * VALUES === this.data.length) {
        const next = new Float32Array(this.data.length * 2);
        next.set(this.data); this.data = next;
      }
      style = { id, art, motion, users: 0, group, key };
      group.set(key, style);
      this.slots[id] = style;
      this.changed.add(style);
    }
    style.users++;
    return style.id;
  }

  private release(style: Style): void {
    this.changed.delete(style);
    style.group.delete(style.key);
    if (style.back) this.batch.release(style.back);
    if (style.front) this.batch.release(style.front);
    this.slots[style.id] = undefined;
    this.free.push(style.id);
  }

  private layer(style: Style, now: number, side: 'front' | 'back', offset: number, rect: number) {
    const data = this.data, ratio = this.painter.ratio;
    // Only the part of the foreground that overlaps the main image is sampled.
    const inner = side === 'front' && !style.art.noFrame;
    const x = inner ? -17 : data[rect], y = inner ? -17 : data[rect + 1];
    const width = inner ? 34 : data[rect + 2] - x, height = inner ? 34 : data[rect + 3] - y;
    let sprite = style[side];
    if (!sprite || sprite.width !== width || sprite.height !== height) {
      if (sprite) this.batch.release(sprite);
      const canvas = document.createElement('canvas');
      canvas.width = width * ratio; canvas.height = height * ratio;
      style[side] = sprite = { canvas, x, y, width, height, version: 0 };
    }
    sprite.version = (sprite.version ?? 0) + 1;
    const paint = (ctx: CanvasRenderingContext2D, left: number, top: number) => {
      ctx.setTransform(ratio, 0, 0, ratio, left - x * ratio, top + (16 - y) * ratio);
      this.painter.paint(ctx, style.art, style.motion, now, side === 'back' ? 'withoutImage' : 'aboveImage');
    };
    if (ratio > 2) {
      const ctx = sprite.canvas.getContext('2d')!;
      ctx.resetTransform(); ctx.clearRect(0, 0, sprite.canvas.width, sprite.canvas.height);
      paint(ctx, 0, 0);
    }
    const slot = this.batch.bind(sprite, sprite, ratio > 2 ? undefined : paint);
    data[offset] = slot.x - x * ratio;
    data[offset + 1] = slot.y - y * ratio;
    data[offset + 2] = slot.page;
  }

  private label(style: Style, now: number, off: number) {
    const { art, motion, group } = style, ratio = this.painter.ratio;
    let variants = this.labels.get(group);
    if (!variants) this.labels.set(group, variants = new Map<number, Sprite>());
    const key = art.subImage ? motion.flags & 6 : 0;
    let sprite = variants.get(key);
    if (!sprite) {
      const canvas = document.createElement('canvas');
      const width = art.subImage ? 104 : 76, height = 96;
      canvas.width = width * ratio; canvas.height = height * ratio;
      const ctx = canvas.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.setTransform(ratio, 0, 0, ratio, 38 * ratio, (art.noFrame ? 54 : 38) * ratio);
      this.painter.labels(ctx, art, motion, now);
      sprite = { canvas, x: -38, y: -38, width, height };
      variants.set(key, sprite);
    }
    const slot = this.batch.bind(sprite, sprite);
    this.data[off] = slot.x + 38 * ratio;
    this.data[off + 1] = slot.y + 38 * ratio;
    this.data[off + 2] = slot.page;
  }

  update(now: number): void {
    this.animated = false;
    if (!this.changed.size) return;
    const data = this.data;
    for (const style of this.changed) {
      const { art, motion } = style;
      // All offsets in the shader are relative to the framed body center,
      // 16 CSS pixels above the Leaflet anchor.
      const base = style.id * VALUES, rect = base + 12;
      const animated = motion.paintActive(now);
      if (style.settled && !animated) {
        data[base + 8] = motion.opacity(now);
        if (!motion.active(now)) this.changed.delete(style);
        continue;
      }
      style.settled = !animated;
      const x = animated ? -38 : art.noFrame ? -29 : -30;
      const y = animated ? -54 : art.noFrame ? -34 : -46;
      const w = art.subImage ? animated ? 104 : 94 : animated ? 76 : art.noFrame ? 58 : 60;
      const h = animated ? 96 : art.noFrame ? 64 : 66;
      data[rect] = x; data[rect + 1] = y + 16;
      data[rect + 2] = x + w; data[rect + 3] = y + h + 16;
      const front = !art.noFrame || art.tier || art.subImage || art.count || art.progress || motion.state?.focus;
      data[base + 18] = -1;
      const shared = animated && !art.progress && !motion.state?.focus && !motion.state?.pulsing
        && (!art.subImage || (!art.noFrame && !motion.subAlpha.active(now)));
      if (shared && (art.noFrame || this.masks.paint(data, base, art, motion, now))) {
        this.animated = true;
        if (art.noFrame) data[base + 2] = data[base + 6] = -1;
        if (art.tier || art.subImage || art.count) this.label(style, now, base + 16);
      } else {
        if (front || motion.state?.pulsing) this.layer(style, now, 'back', base, rect);
        else data[base + 2] = -1;
        if (front && art.noFrame && !motion.state?.pulsing) data.copyWithin(base + 4, base, base + 4);
        else if (front) this.layer(style, now, 'front', base + 4, rect);
        else data[base + 6] = -1;
      }
      data[base + 8] = motion.opacity(now);
      data[base + 9] = this.filters ? motion.grayscale.value(now) : 0;
      data[base + 10] = this.filters && art.noFrame ? motion.invert.value(now) : 0;
      data[base + 11] = art.noFrame ? motion.imageAlpha.value(now) : 1;
      if (!motion.active(now)) this.changed.delete(style);
    }
    this.masks.upload();
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, STYLE_COLUMNS * STYLE_TEXELS,
      Math.ceil(this.slots.length / STYLE_COLUMNS), gl.RGBA, gl.FLOAT, data);
  }

  invalidate(reason: 'font' | 'companion'): void {
    for (const style of this.slots) {
      if (!style || !(reason === 'font' ? style.art.tier || style.art.count : style.art.subImage)) continue;
      style.settled = false;
      this.changed.add(style);
      const variants = this.labels.get(style.group);
      if (variants) for (const sprite of variants.values()) this.batch.release(sprite);
      this.labels.delete(style.group);
    }
  }

  dispose(): void {
    for (const style of this.slots) if (style) this.release(style);
    for (const variants of this.labels.values()) for (const sprite of variants.values()) this.batch.release(sprite);
    this.masks.dispose(); this.gl.deleteTexture(this.texture);
  }
}
