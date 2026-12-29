/// <reference lib="es2021.weakref" />
import { MarkerMotion, curves, ease } from '@/services/map/core/canvas/canvasMarkerMotion';
import palette from './canvasMarkerPalette.module.scss';

export interface MarkerArt {
  image: string; subImage: string; noFrame: boolean; tier: string; count?: string; progress?: number;
  progressShape?: 'diamond' | 'badge';
}
export interface Sprite { canvas: HTMLCanvasElement; x: number; y: number; width: number; height: number; version?: number; parts?: readonly Sprite[] }
export interface AnimatedSprite { render(now: number): Sprite }
export interface PulseLayers { underlay?: Sprite; overlay: Sprite }
type PaintLayer = 'all' | 'underlay' | 'overlay' | 'body' | 'count' | 'withoutImage' | 'aboveImage';
interface Asset { image: HTMLImageElement; ready: boolean; used: number }
interface Badge { x: number; y: number; width: number; height: number; baseline: number; version: number }
const MAX_IDLE_IMAGES = 32;
const MAX_IDLE_IMAGE_BYTES = 8 * 1024 * 1024;
const WHITE = 'rgb(248,248,248)';
// Shared raster parts require stable raster sampling. Vector/unknown sources keep
// the authored whole-sprite path (SVG rasterization can depend on its draw target).
const isRaster = (url: string) => !url || /^data:image\/(?:png|jpe?g|webp|avif)[;,]/i.test(url)
  || /\.(?:png|jpe?g|webp|avif)$/i.test(url.split(/[?#]/, 1)[0]);
const FRAME_ART: MarkerArt = { image: '', subImage: '', noFrame: false, tier: '' };
const PROGRESS_FRAME_ART: MarkerArt = { ...FRAME_ART, progress: 1 };
const accent = (value: number) => `rgb(${248 + 7 * value},${248 - 52 * value},${248 - 208 * value})`;
const { darkText, lightText } = palette;
const PROGRESS_START = 145 * Math.PI / 180;
const PROGRESS_SWEEP = 250 * Math.PI / 180;
const INNER_PROGRESS_WIDTH = 2.1;
const PROGRESS_TRACK_WIDTH = 2.7;
const PROGRESS_FILL_WIDTH = 3;
const CRATE_ART_SIZE = 84, CRATE_PROGRESS_RADIUS = 26;
const FRAME_OUTLINE_RADIUS = 17;
const FRAME_OUTLINE_WIDTH = 2;
const COMPANION_X = 36, COMPANION_SIZE = 40;
const PROGRESS_FRAME_GUTTER = 1.8;
// Keep the open gauge separate from the continuous OEM marker outline.
export const progressRadius = (noFrame: boolean) => noFrame ? 25
  : FRAME_OUTLINE_RADIUS + (INNER_PROGRESS_WIDTH + PROGRESS_FILL_WIDTH) / 2 + PROGRESS_FRAME_GUTTER;
export const markerFrameRadius = (progress: boolean) => progress
  ? progressRadius(false) + PROGRESS_FILL_WIDTH / 2 : FRAME_OUTLINE_RADIUS + FRAME_OUTLINE_WIDTH / 2;
// The chest gauge is drawn on the shoulders and top of the diamond.
export const diamondProgressExtent = (size: number) => CRATE_PROGRESS_RADIUS * size / CRATE_ART_SIZE + PROGRESS_FILL_WIDTH / 2;
export const markerBodyOffset = (art: MarkerArt) => art.noFrame ? 0 : -16;
const tierColors: Record<string, { background: string; text: string }> = {
  L1: { background: palette.l1, text: darkText },
  L2: { background: palette.l2, text: darkText },
  L3: { background: palette.l3, text: darkText },
  L4: { background: palette.l4, text: darkText },
  L5: { background: palette.l5, text: darkText },
  L6: { background: palette.l6, text: lightText },
  B1: { background: palette.b1, text: lightText },
  B2: { background: palette.b2, text: lightText },
  B3: { background: palette.b3, text: lightText },
  B4: { background: palette.b4, text: lightText },
};

/** Instance-owned assets. A state change never clears assets or another point's pixels. */
export class MarkerPainter {
  private assets = new Map<string, Asset>();
  private assetUse = 0;
  private sprites = new Map<string, Sprite>();
  private shared?: Map<string, WeakRef<Sprite>>;
  private sharedInsertions = 0;
  private versions = new Map<string, number>();
  private animated = new WeakMap<MarkerMotion, Map<string, AnimatedSprite>>();
  private pulses = new WeakMap<MarkerMotion, { key: string; animation: AnimatedSprite }>();
  private framePulses = new Map<string, AnimatedSprite>();
  private pulseFrame = NaN;
  private artKeys = new WeakMap<MarkerArt, string>();
  private badgeContext?: CanvasRenderingContext2D;
  private badges = new WeakMap<MarkerArt, Badge>();
  private tiers = new WeakMap<MarkerArt, Badge>();
  private spriteUrls = new WeakMap<Sprite, readonly string[]>();
  private clusterBodies = new WeakMap<MarkerArt, MarkerArt>();
  private rasterized = new WeakMap<Sprite, number>();
  private disposed = false;
  hoverDecoration = '';
  selectedDecoration = '';
  /** One delayed retry for standalone 2D artwork. Zero keeps the map's normal loading policy. */
  imageRetryDelay = 0;
  font = '700 10.5px sans-serif';
  countFont = '700 11.5px sans-serif';
  fontVersion = 0;
  constructor(public ratio: number, private invalidate: (url: string) => void, private require2D?: () => void,
    private requireTextureAccess = Boolean(require2D)) {
    if (typeof WeakRef !== 'undefined') this.shared = new Map();
  }
  setRatio(ratio: number): void {
    if (ratio === this.ratio) return;
    this.ratio = ratio;
    this.sprites.clear(); this.shared?.clear(); this.sharedInsertions = 0; this.animated = new WeakMap(); this.pulses = new WeakMap(); this.framePulses.clear();
  }
  private artKey(art: MarkerArt): string {
    let key = this.artKeys.get(art);
    if (!key) { key = JSON.stringify(art); this.artKeys.set(art, key); }
    return `${key}|${this.versions.get(art.image) ?? 0}|${this.versions.get(art.subImage) ?? 0}|${this.versions.get(this.hoverDecoration) ?? 0}|${this.versions.get(this.selectedDecoration) ?? 0}|${this.fontVersion}`;
  }
  private asset(url: string, priority: 'auto' | 'high' = 'auto'): HTMLImageElement | undefined {
    if (!url) return;
    let asset = this.assets.get(url);
    if (!asset) {
      const load = (image: HTMLImageElement, ready: () => void) => {
        let started = false;
        const decode = () => {
          if (started) return;
          started = true;
          void (image.decode?.() ?? Promise.resolve()).catch(() => {}).then(ready);
        };
        image.onload = decode;
        image.src = url;
        // A warm cache can already have the bytes before load is dispatched.
        // Start its promise now, but never equate complete with decoded pixels.
        if (image.complete && image.naturalWidth > 0) decode();
      };
      const image = new Image();
      image.decoding = 'async';
      image.fetchPriority = priority;
      if (this.requireTextureAccess) image.crossOrigin = 'anonymous';
      asset = { image, ready: false, used: 0 };
      this.assets.set(url, asset);
      const markReady = () => {
        if (this.disposed || this.assets.get(url) !== asset || asset!.image !== image) return;
        asset!.ready = true;
        this.versions.set(url, (this.versions.get(url) ?? 0) + 1);
        this.invalidate(url);
      };
      image.onerror = () => {
        if (this.disposed || this.assets.get(url) !== asset) return;
        if (!this.require2D) {
          if (this.imageRetryDelay > 0) {
            image.onerror = null;
            setTimeout(() => {
              if (!this.disposed && this.assets.get(url)?.image === image) image.src = url;
            }, this.imageRetryDelay);
          }
          return;
        }
        // Preserve existing URL support when a host image does not grant CORS texture access.
        const fallback = new Image(); fallback.decoding = 'async'; fallback.fetchPriority = image.fetchPriority; asset!.image = fallback;
        load(fallback, () => {
          if (this.disposed || this.assets.get(url) !== asset) return;
          asset!.ready = true; this.versions.set(url, (this.versions.get(url) ?? 0) + 1);
          this.require2D?.(); this.invalidate(url);
        });
      };
      load(image, markReady);
    }
    // Canvas images have no visible DOM box to trigger the browser's normal
    // priority promotion. Promote an existing buffered request when it enters view.
    if (!asset.ready && priority === 'high') asset.image.fetchPriority = 'high';
    asset.used = ++this.assetUse;
    return asset.ready ? asset.image : undefined;
  }
  isReady(url: string): boolean { return !url || this.assets.get(url)?.ready === true; }
  isArtReady(art: MarkerArt): boolean { return this.isReady(art.image) && this.isReady(art.subImage); }
  private image(ctx: CanvasRenderingContext2D, url: string, x: number, y: number, width: number, height: number, contain: boolean) {
    const image = this.asset(url);
    if (!image) return;
    const scale = (contain ? Math.min : Math.max)(width / image.naturalWidth, height / image.naturalHeight);
    const w = image.naturalWidth * scale, h = image.naturalHeight * scale;
    if (!contain && (w > width || h > height)) {
      const sw = width / scale, sh = height / scale;
      ctx.drawImage(image, (image.naturalWidth - sw) / 2, (image.naturalHeight - sh) / 2, sw, sh, x, y, width, height);
    } else ctx.drawImage(image, x + (width - w) / 2, y + (height - h) / 2, w, h);
  }
  private circle(ctx: CanvasRenderingContext2D, radius: number, fill?: string, stroke?: string, width = FRAME_OUTLINE_WIDTH) {
    ctx.beginPath(); ctx.arc(0, 0, radius, 0, Math.PI * 2);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = width; ctx.stroke(); }
  }
  discs(ctx: CanvasRenderingContext2D, bg = WHITE): void {
    ctx.save(); ctx.shadowColor = '#000'; ctx.shadowBlur = 10 * this.ratio;
    this.circle(ctx, 14, WHITE);
    this.circle(ctx, 14, bg);
    ctx.restore();
  }
  private frame(ctx: CanvasRenderingContext2D, bg: string, border: string, progress: number, cached?: HTMLCanvasElement) {
    // Both official shadowed discs are retained, including their separate shadows.
    // Canvas shadows use backing pixels, unlike paths transformed by the DPR matrix.
    if (cached) ctx.drawImage(cached, -32, -32, 64, 64);
    else this.discs(ctx, bg);
    ctx.save();
    if (progress > 0) {
      ctx.shadowColor = palette.progressShadow;
      ctx.shadowBlur = this.ratio;
    }
    this.circle(ctx, FRAME_OUTLINE_RADIUS, undefined, border,
      progress > 0 ? INNER_PROGRESS_WIDTH : FRAME_OUTLINE_WIDTH);
    ctx.restore();
  }
  private arrow(ctx: CanvasRenderingContext2D, selected: number, paired: boolean, color: string, shadow?: HTMLCanvasElement) {
    ctx.save();
    if (paired) ctx.rotate(-Math.PI / 2 * selected);
    const bottom = paired ? 0 : 2 * selected;
    // CSS drop-shadow's blur is a Gaussian sigma; shadowBlur is twice that sigma.
    if (shadow) {
      ctx.imageSmoothingQuality = 'low';
      ctx.drawImage(shadow, -14, 9 + bottom, 28, 26);
    } else {
      ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = 4 * this.ratio;
    }
    ctx.beginPath(); ctx.moveTo(-5, 18 + bottom); ctx.lineTo(5, 18 + bottom); ctx.lineTo(0, 25 + bottom); ctx.closePath();
    ctx.fillStyle = color; ctx.fill(); ctx.restore();
  }
  arrowShadow(): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = 28 * this.ratio; canvas.height = 26 * this.ratio;
    const ctx = canvas.getContext('2d')!;
    // Project just the blur onto the canvas. The triangle itself is drawn
    // from its path at the requested pose, retaining native antialiasing.
    ctx.setTransform(this.ratio, 0, 0, this.ratio, -canvas.width / 2, -9 * this.ratio);
    ctx.shadowOffsetX = canvas.width;
    this.arrow(ctx, 0, false, '#000');
    return canvas;
  }
  /** The packed image atlas uses the same crop, density and smoothing as the authored painter. */
  paintImage(ctx: CanvasRenderingContext2D, art: MarkerArt): void {
    const size = art.noFrame ? 50 : 32;
    ctx.imageSmoothingQuality = 'high';
    this.image(ctx, art.image, -size / 2, -size / 2, size, size, art.noFrame);
  }
  paint(ctx: CanvasRenderingContext2D, art: MarkerArt, motion: MarkerMotion, now: number, layer: PaintLayer = 'all', frame?: { discs: HTMLCanvasElement; shadow: HTMLCanvasElement }, withLabels = true): void {
    const state = motion.state!;
    const progress = art.progress ?? 0;
    ctx.save();
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(0, markerBodyOffset(art));
    if (layer === 'count') { this.paintCount(ctx, art); ctx.restore(); return; }
    if (!art.noFrame && layer !== 'overlay' && layer !== 'aboveImage') {
      this.frame(ctx, accent(motion.background.value(now)), accent(motion.border.value(now)), progress, frame && !motion.background.value(now) ? frame.discs : undefined);
    }
    if (layer === 'underlay') { ctx.restore(); return; }
    if ((layer === 'all' || layer === 'body' || layer === 'withoutImage') && (!art.noFrame || state.pulsing)) {
      const pulse = ease(((now - motion.pulseStart) % 1150) / 1150, curves.easeOut);
      const alpha = state.pulsing ? 0.95 * (1 - pulse) : motion.ringAlpha.value(now);
      const radius = (art.noFrame ? 13 : 14) + 1 + (state.pulsing ? 4 + 10 * pulse : motion.ringOffset.value(now));
      if (alpha > 0) this.circle(ctx, radius, undefined, `rgba(248,248,248,${alpha})`);
    }
    const size = art.noFrame ? 50 : 32;
    if (layer !== 'aboveImage' && layer !== 'withoutImage') {
      ctx.save();
      const invert = motion.invert.value(now);
      const grayscale = motion.grayscale.value(now);
      ctx.filter = `${grayscale ? `grayscale(${grayscale})` : ''} ${art.noFrame && invert ? `invert(${invert})` : ''}`.trim() || 'none';
      ctx.globalAlpha *= art.noFrame ? motion.imageAlpha.value(now) : 1;
      this.paintImage(ctx, art);
      ctx.restore();
    }
    if (progress > 0 && art.progressShape !== 'badge') {
      if (art.progressShape === 'diamond') this.paintDiamondProgress(ctx, size, progress);
      else this.paintCircleProgress(ctx, progressRadius(art.noFrame), progress);
    }
    if (!art.noFrame) {
      this.arrow(ctx, motion.arrow.value(now), !!art.subImage, accent(motion.border.value(now)), frame?.shadow);
    }
    if (art.subImage) {
      ctx.save(); ctx.translate(COMPANION_X, 0); ctx.globalAlpha *= motion.subAlpha.value(now);
      const decoration = (url: string, size: number, scale: number, alpha: number) => {
        if (!alpha) return;
        ctx.save(); ctx.globalAlpha *= alpha;
        this.image(ctx, url, -size * scale / 2, -size * scale / 2, size * scale, size * scale, true); ctx.restore();
      };
      decoration(this.selectedDecoration, 25, motion.selectedScale.value(now), motion.selectedDecoration.value(now));
      decoration(this.hoverDecoration, 30, motion.hoverScale.value(now), motion.hoverDecoration.value(now));
      ctx.restore();
    }
    if (!withLabels) { ctx.restore(); return; }
    this.labels(ctx, art, motion, now, layer !== 'body');
    if (state.focus) { ctx.strokeStyle = '#f8f8f8'; ctx.lineWidth = 2; ctx.strokeRect(-size / 2 - 2, -size / 2 - 2, size + 4, size + 4); }
    ctx.restore();
  }
  /** The companion image and floor label sit above all animated decorations. */
  labels(ctx: CanvasRenderingContext2D, art: MarkerArt, motion: MarkerMotion, now: number, includeCount = true): void {
    if (art.subImage) {
      ctx.save(); ctx.translate(COMPANION_X, 0); ctx.globalAlpha *= motion.subAlpha.value(now);
      if (motion.state?.offLayer) ctx.filter = 'grayscale(1)';
      this.image(ctx, art.subImage, -COMPANION_SIZE / 2, -COMPANION_SIZE / 2, COMPANION_SIZE, COMPANION_SIZE, true); ctx.restore();
    }
    const tier = this.tierBadge(art);
    if (tier) {
      ctx.save(); ctx.font = this.font;
      const { x, y, width, height, baseline } = tier;
      const colors = tierColors[art.tier];
      ctx.beginPath(); ctx.roundRect(x, y, width, height, height / 2);
      ctx.fillStyle = colors?.background ?? 'transparent'; ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 4 * this.ratio; ctx.shadowOffsetY = this.ratio;
      ctx.fill(); ctx.shadowColor = 'transparent';
      ctx.fillStyle = colors?.text ?? (art.tier.startsWith('B') ? lightText : darkText); ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
      ctx.fillText(art.tier, x + width / 2, baseline); ctx.restore();
    }
    if (includeCount) this.paintCount(ctx, art);
  }
  companionBounds(art: MarkerArt) {
    const image = art.subImage && this.assets.get(art.subImage)?.image;
    if (!image || !image.naturalWidth || !image.naturalHeight || !this.isReady(art.subImage)) return;
    const scale = COMPANION_SIZE / Math.max(image.naturalHeight, image.naturalWidth);
    const width = image.naturalWidth * scale, height = image.naturalHeight * scale;
    return { x: COMPANION_X - width / 2, y: -height / 2, width, height };
  }
  countBadge(art: MarkerArt) {
    if (!art.count) return;
    const cached = this.badges.get(art);
    if (cached?.version === this.fontVersion) return cached;
    const ctx = this.badgeContext ??= document.createElement('canvas').getContext('2d')!;
    ctx.font = this.countFont;
    const metrics = ctx.measureText(art.count);
    const gauge = art.progressShape === 'badge';
    const width = gauge ? Math.max(22, metrics.width + 11) : Math.max(18, metrics.width + 8);
    const height = gauge ? width : 18;
    const x = (art.noFrame ? 24 : 25) - width, y = art.noFrame ? -25 : -26;
    const baseline = y + (height + metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2;
    const badge = { x, y, width, height, baseline, version: this.fontVersion };
    this.badges.set(art, badge);
    return badge;
  }
  tierBadge(art: MarkerArt) {
    if (!art.tier) return;
    const cached = this.tiers.get(art);
    if (cached?.version === this.fontVersion) return cached;
    const ctx = this.badgeContext ??= document.createElement('canvas').getContext('2d')!;
    ctx.font = this.font;
    const metrics = ctx.measureText(art.tier), width = Math.max(16, metrics.width + 6), height = 16;
    const x = art.noFrame ? -width / 2 : 23.2 - width, y = art.noFrame ? -25 : -23.2;
    const baseline = y + (height + metrics.fontBoundingBoxAscent - metrics.fontBoundingBoxDescent) / 2;
    const badge = { x, y, width, height, baseline, version: this.fontVersion };
    this.tiers.set(art, badge);
    return badge;
  }
  private paintCount(ctx: CanvasRenderingContext2D, art: MarkerArt): void {
    if (art.count) {
      ctx.save(); ctx.font = this.countFont;
      const { x, y, width, height, baseline } = this.countBadge(art)!;
      const gauge = art.progressShape === 'badge';
      ctx.beginPath(); ctx.roundRect(x, y, width, height, height / 2);
      ctx.fillStyle = gauge ? palette.progressBadge : art.noFrame ? palette.countBadgeMuted : palette.countBadge;
      ctx.shadowColor = palette.countShadow; ctx.shadowOffsetX = -this.ratio; ctx.shadowOffsetY = this.ratio; ctx.shadowBlur = 2 * this.ratio;
      ctx.fill(); ctx.shadowColor = 'transparent';
      if (gauge) {
        ctx.save();
        ctx.translate(x + width / 2, y + height / 2);
        this.paintCircleProgress(ctx, (width - 6) / 2, art.progress ?? 0, palette.badgeTrack);
        ctx.restore();
      }
      ctx.fillStyle = gauge ? lightText : palette.countText; ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
      ctx.fillText(art.count, x + width / 2, baseline); ctx.restore();
    }
  }
  private paintDiamondProgress(ctx: CanvasRenderingContext2D, size: number, progress: number): void {
    ctx.save();
    // The five crate icons share the same diamond in their 84px artwork.
    const scale = size / CRATE_ART_SIZE;
    ctx.scale(scale, scale);
    ctx.translate(-42, -42);
    // The chest and its class emblem sit in front of the diamond.
    ctx.beginPath();
    ctx.rect(0, 0, 84, 84);
    ctx.rect(20, 28, 44, 27);
    ctx.clip('evenodd');
    ctx.beginPath();
    ctx.rect(0, 0, 84, 84);
    ctx.rect(34, 46, 16, 19);
    ctx.clip('evenodd');

    const radius = CRATE_PROGRESS_RADIUS;
    // End on the lower sides, before the bottom tip. Both caps and their
    // shadows keep a visible opening even with a full progress stroke.
    const gap = 10;
    const endY = 42 + radius - gap;
    ctx.beginPath();
    ctx.moveTo(42 - gap, endY);
    ctx.lineTo(42 - radius, 42);
    ctx.lineTo(42, 42 - radius);
    ctx.lineTo(42 + radius, 42);
    ctx.lineTo(42 + gap, endY);
    this.strokeProgress(ctx, progress, (4 * radius - 2 * gap) * Math.SQRT2, scale);
    ctx.restore();
  }
  private paintCircleProgress(ctx: CanvasRenderingContext2D, radius: number, progress: number, track?: string): void {
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, radius, PROGRESS_START, PROGRESS_START + PROGRESS_SWEEP);
    this.strokeProgress(ctx, progress, radius * PROGRESS_SWEEP, 1, track);
    ctx.restore();
  }
  private strokeProgress(ctx: CanvasRenderingContext2D, progress: number, length: number, scale: number, track = palette.progressTrack): void {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = PROGRESS_TRACK_WIDTH / scale;
    ctx.strokeStyle = track;
    ctx.shadowColor = palette.progressShadow;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = this.ratio;
    ctx.shadowBlur = 1.9 * this.ratio;
    ctx.stroke();

    if (progress <= 0) return;
    ctx.lineWidth = PROGRESS_FILL_WIDTH / scale;
    ctx.strokeStyle = palette.progressFill;
    ctx.shadowBlur = 2.3 * this.ratio;
    if (progress < 1) ctx.setLineDash([progress * length, length]);
    ctx.stroke();
  }
  sprite(art: MarkerArt, motion: MarkerMotion, now: number): Sprite {
    return this.cachedSprite(art, motion, now, 'all');
  }
  private cachedSprite(art: MarkerArt, motion: MarkerMotion, now: number, layer: PaintLayer): Sprite {
    const state = motion.state!;
    const badgeGauge = art.progressShape === 'badge' ? art.progress ?? 0 : '';
    const key = layer === 'underlay' ? `underlay|${motion.border.target}|${motion.background.target}|${+(art === PROGRESS_FRAME_ART)}`
      : layer === 'count' ? `count|${art.count}|${+art.noFrame}|${badgeGauge}|${this.countFont}|${this.fontVersion}`
        : `${layer}|${this.artKey(art)}|${motion.kind}|${+state.selected}${+state.checked}${+state.offLayer}${+state.hover}${+state.focus}|${layer === 'body' ? 0 : +state.disappearing}`;
    let sprite = this.sprites.get(key) ?? this.shared?.get(key)?.deref();
    if (sprite) return sprite;
    const x = art.noFrame ? -29 : -30, y = art.noFrame ? -34 : -46;
    const width = art.subImage && layer !== 'count' ? 94 : art.noFrame ? 58 : 60;
    const height = art.noFrame ? 64 : 66;
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(width * this.ratio); canvas.height = Math.ceil(height * this.ratio);
    const ctx = canvas.getContext('2d')!; ctx.scale(this.ratio, this.ratio); ctx.translate(-x, -y);
    this.paint(ctx, art, motion, now, layer);
    sprite = { canvas, x, y, width: canvas.width / this.ratio, height: canvas.height / this.ratio };
    this.remember(key, sprite, layer === 'count' ? FRAME_ART : art); return sprite;
  }
  private remember(key: string, sprite: Sprite, art: MarkerArt): void {
    this.spriteUrls.set(sprite, [art.image, art.subImage].filter(Boolean));
    // Entries may still own artwork evicted from the strong cache. Reuse those
    // immutable pixels without retaining additional canvases or uploading copies.
    if (this.shared) {
      this.shared.set(key, new WeakRef(sprite));
      if (++this.sharedInsertions % 256 === 0) {
        for (const [oldKey, reference] of this.shared) if (!reference.deref()) this.shared.delete(oldKey);
      }
      if (this.shared.size > 2048) this.shared.delete(this.shared.keys().next().value!);
    }
    // Bounded instance cache, independent of point count. Eviction never removes rendered pixels.
    if (this.sprites.size >= 512) this.sprites.delete(this.sprites.keys().next().value!);
    this.sprites.set(key, sprite);
  }
  /** Static cluster artwork uploads its body and number badge only once each. */
  gpuSprite(art: MarkerArt, motion: MarkerMotion, now: number): Sprite {
    if (!art.count || motion.state?.focus || motion.paintActive(now)
      || !isRaster(art.image) || !isRaster(art.subImage)
      || art.subImage && (motion.hoverDecoration.target > 0 && !isRaster(this.hoverDecoration)
        || motion.selectedDecoration.target > 0 && !isRaster(this.selectedDecoration))) return this.sprite(art, motion, now);
    const key = `composite|${this.artKey(art)}|${motion.flags & 31}|${motion.kind}`;
    const cached = this.sprites.get(key) ?? this.shared?.get(key)?.deref();
    if (cached) return cached;
    let bodyArt = this.clusterBodies.get(art);
    if (!bodyArt) {
      bodyArt = { ...art, count: undefined, progress: art.progressShape === 'badge' ? undefined : art.progress };
      this.clusterBodies.set(art, bodyArt);
    }
    const body = this.cachedSprite(bodyArt, motion, now, 'body');
    const badge = this.cachedSprite(art, motion, now, 'count');
    // The canvas supplies an identity and dimensions; pixels stay on the GPU.
    // Canvas2D materializes the same two parts lazily after graphics fallback.
    const canvas = document.createElement('canvas');
    canvas.width = body.canvas.width; canvas.height = body.canvas.height;
    const sprite: Sprite = { canvas, x: body.x, y: body.y, width: body.width, height: body.height, parts: [body, badge] };
    this.remember(key, sprite, art); return sprite;
  }
  raster(sprite: Sprite): Sprite {
    if (sprite.parts && this.rasterized.get(sprite) !== (sprite.version ?? 0)) {
      const ratio = sprite.canvas.width / sprite.width, ctx = sprite.canvas.getContext('2d')!;
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, sprite.canvas.width, sprite.canvas.height);
      ctx.setTransform(ratio, 0, 0, ratio, -sprite.x * ratio, -sprite.y * ratio);
      for (const part of sprite.parts) ctx.drawImage(part.canvas, part.x, part.y, part.width, part.height);
      this.rasterized.set(sprite, sprite.version ?? 0);
    }
    return sprite;
  }
  pulseLayers(art: MarkerArt, motion: MarkerMotion, now: number): PulseLayers {
    // Keep the authored order: shadow/frame, ring, then image/arrow/badges.
    // The caller only uses these layers at group opacity 1 and a settled pose.
    const frame = (art.progress ?? 0) > 0 ? PROGRESS_FRAME_ART : FRAME_ART;
    return { underlay: art.noFrame ? undefined : this.cachedSprite(frame, motion, now, 'underlay'),
      overlay: this.cachedSprite(art, motion, now, 'overlay') };
  }
  beginFrame(now: number): void {
    if (this.pulseFrame !== now) { this.pulseFrame = now; this.framePulses.clear(); }
  }
  pulse(motion: MarkerMotion, now: number): Sprite {
    this.beginFrame(now);
    const start = motion.pulseStart, noFrame = !!(motion.kind & 1), key = `${+noFrame}:${start}`;
    // Hover/floor variants can share the same ring clock without sharing their
    // mutable artwork state. The per-frame index retains no historical cohorts.
    const owned = this.pulses.get(motion);
    let cached = this.framePulses.get(key) ?? (owned?.key === key ? owned.animation : undefined);
    if (!cached) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = Math.ceil(64 * this.ratio);
      const sprite: Sprite = { canvas, x: -32, y: -32, width: canvas.width / this.ratio, height: canvas.height / this.ratio, version: 0 };
      const ctx = canvas.getContext('2d')!;
      let at = NaN;
      cached = { render: time => {
        if (at === time) return sprite;
        at = time; sprite.version = (sprite.version ?? 0) + 1;
        ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
        ctx.clearRect(0, 0, sprite.width, sprite.height); ctx.translate(32, 32);
        const phase = ease(((time - start) % 1150) / 1150, curves.easeOut);
        this.circle(ctx, (noFrame ? 18 : 19) + 10 * phase, undefined, `rgba(248,248,248,${0.95 * (1 - phase)})`);
        return sprite;
      } };
    }
    if (owned?.animation !== cached || owned?.key !== key) this.pulses.set(motion, { key, animation: cached });
    this.framePulses.set(key, cached);
    return cached.render(now);
  }
  animation(art: MarkerArt, motion: MarkerMotion): AnimatedSprite {
    // A whole batch with the same motion and artwork paints once per frame, not once per point.
    let palette = this.animated.get(motion);
    if (!palette) this.animated.set(motion, palette = new Map<string, AnimatedSprite>());
    const key = this.artKey(art);
    let cached = palette.get(key);
    if (!cached) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil((art.subImage ? 104 : 76) * this.ratio); canvas.height = Math.ceil(96 * this.ratio);
      const sprite: Sprite = { canvas, x: -38, y: -54, width: canvas.width / this.ratio, height: canvas.height / this.ratio, version: 0 };
      const ctx = canvas.getContext('2d')!;
      let at = NaN;
      cached = { render: now => {
        if (at === now) return sprite;
        at = now; sprite.version = (sprite.version ?? 0) + 1;
        ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
        ctx.clearRect(0, 0, sprite.width, sprite.height);
        ctx.translate(-sprite.x, -sprite.y); this.paint(ctx, art, motion, now);
        return sprite;
      } };
      palette.set(key, cached);
    }
    return cached;
  }
  dynamic(art: MarkerArt, motion: MarkerMotion, now: number): Sprite { return this.animation(art, motion).render(now); }
  preload(url: string, priority: 'auto' | 'high' = 'auto') { this.asset(url, priority); }
  retainAssets(urls: Set<string>): void {
    urls.add(this.hoverDecoration); urls.add(this.selectedDecoration);
    // A short region round trip should not decode the same small icon again.
    // Bound idle decoded pixels as well as objects; large art must fit the
    // spare pixel budget. Active artwork remains owned by the current scene.
    const idle = [...this.assets].filter(([url, asset]) => !urls.has(url) && asset.ready)
      .sort(([, a], [, b]) => b.used - a.used);
    let count = 0, bytes = 0;
    for (const [url, asset] of idle) {
      const size = asset.image.naturalWidth * asset.image.naturalHeight * 4;
      if (size <= 0 || count >= MAX_IDLE_IMAGES || bytes + size > MAX_IDLE_IMAGE_BYTES) continue;
      urls.add(url); count++; bytes += size;
    }
    for (const [url, asset] of this.assets) if (!urls.has(url)) {
      asset.image.onload = asset.image.onerror = null;
      this.assets.delete(url);
    }
    // Keep version identities across eviction so a retained sprite cannot be
    // mistaken for fresh artwork after the same URL is decoded again.
    const unused = (sprite: Sprite) => this.spriteUrls.get(sprite)?.some(url => !urls.has(url));
    for (const [key, sprite] of this.sprites) if (unused(sprite)) this.sprites.delete(key);
    for (const [key, ref] of this.shared ?? []) {
      const sprite = ref.deref();
      if (!sprite || unused(sprite)) this.shared!.delete(key);
    }
    this.framePulses.clear();
  }
  snapshot(art: MarkerArt, motion: MarkerMotion, now: number): Sprite {
    // A disappearing representation may be mid-hover. Never cache that transient pose as rest.
    const source = this.dynamic(art, motion, now), canvas = document.createElement('canvas');
    canvas.width = source.canvas.width; canvas.height = source.canvas.height;
    canvas.getContext('2d')!.drawImage(source.canvas, 0, 0);
    return { ...source, canvas };
  }
  dispose(): void {
    this.disposed = true;
    for (const asset of this.assets.values()) asset.image.onload = asset.image.onerror = null;
    this.assets.clear(); this.sprites.clear(); this.shared?.clear(); this.sharedInsertions = 0; this.versions.clear(); this.animated = new WeakMap(); this.pulses = new WeakMap(); this.framePulses.clear(); this.artKeys = new WeakMap(); this.spriteUrls = new WeakMap(); this.clusterBodies = new WeakMap(); this.rasterized = new WeakMap();
  }
}
