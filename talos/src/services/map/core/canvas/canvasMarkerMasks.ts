import type { MarkerArt, MarkerPainter } from './canvasMarkerPaint';
import type { MarkerMotion } from './canvasMarkerMotion';

// Negative page indices distinguish missing layers (-1) and animation
// sheets. Only an unpaired arrow can use the shorter foreground crop.
export const ARROW_PAGE = -2;
const PAIR_PAGE = -3;

export class MarkerMasks {
  private artwork = new Map<boolean, CanvasRenderingContext2D>();
  private ctx: CanvasRenderingContext2D;
  readonly shadow: HTMLCanvasElement;
  readonly discs: HTMLCanvasElement;
  private shared = new Map<MarkerMotion, number>();
  private poses = new Map<string, number>();
  readonly texture: WebGLTexture;
  private x = 0;
  private y = 0;
  private row = 0;
  private width = 0;
  private height = 0;

  constructor(private gl: WebGL2RenderingContext, private painter: MarkerPainter, capacity: number) {
    const side = capacity < 512 ? 1024 : 2048;
    const sheet = document.createElement('canvas');
    sheet.width = sheet.height = side;
    this.ctx = sheet.getContext('2d')!;
    const base = this.discs = document.createElement('canvas');
    base.width = base.height = 64 * painter.ratio;
    const ctx = base.getContext('2d')!;
    ctx.setTransform(painter.ratio, 0, 0, painter.ratio, base.width / 2, base.width / 2);
    painter.discs(ctx);
    this.shadow = painter.arrowShadow();
    this.texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, side, side);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  }

  paint(data: Float32Array, off: number, art: MarkerArt, motion: MarkerMotion, now: number): boolean {
    const { ctx, painter } = this, d = painter.ratio;
    const paired = !!art.subImage;
    let previous = this.shared.get(motion);
    if (previous === undefined) {
      // An off-floor icon animates its grayscale independently, while the frame
      // and pointer are identical. Compare all channels that affect this pass.
      const values = [motion.arrow.value(now), motion.border.value(now), motion.background.value(now),
        motion.ringOffset.value(now), motion.ringAlpha.value(now)];
      if (paired) values.push(motion.subAlpha.value(now), motion.selectedScale.value(now), motion.selectedDecoration.value(now),
        motion.hoverScale.value(now), motion.hoverDecoration.value(now));
      const key = values.join(',');
      previous = this.poses.get(key);
      if (previous !== undefined) this.shared.set(motion, previous);
      else this.poses.set(key, off);
    }
    if (previous !== undefined) {
      data.copyWithin(off, previous, previous + 8);
      data.copyWithin(off + 12, previous + 12, previous + 16);
      return true;
    }
    const w = (paired ? 126 : 66) * d, h = (paired ? 68 : 78) * d;
    if (w > ctx.canvas.width) { this.poses.clear(); return false; }
    if (this.x + w > ctx.canvas.width) { this.y += this.row; this.row = this.x = 0; }
    if (this.y + h > ctx.canvas.height) {
      this.poses.clear();
      return false;
    }
    this.shared.set(motion, off);
    const cx = this.x + 33 * d, cy = this.y + 33 * d;
    ctx.setTransform(d, 0, 0, d, cx, cy + 16 * d);
    if (d === 2) painter.paint(ctx, art, motion, now, 'withoutImage', this, false);
    else {
      let tile = this.artwork.get(paired);
      if (!tile) {
        const canvas = document.createElement('canvas');
        canvas.width = (paired ? 104 : 76) * d; canvas.height = 96 * d;
        tile = canvas.getContext('2d')!; this.artwork.set(paired, tile);
      }
      tile.setTransform(d, 0, 0, d, 0, 0);
      tile.clearRect(0, 0, 104, 96); tile.translate(38, 54);
      painter.paint(tile, art, motion, now, 'withoutImage', undefined, false);
      ctx.drawImage(tile.canvas, -38, -54, paired ? 104 : 76, 96);
    }
    data[off] = cx; data[off + 1] = cy; data[off + 2] = ARROW_PAGE;
    const fx = paired ? cx + 74 * d : cx, fy = paired ? cy : cy + 26 * d;
    ctx.save(); ctx.setTransform(d, 0, 0, d, fx, fy + 16 * d);
    ctx.beginPath();
    if (paired) ctx.rect(-17, -33, 34, 34);
    else ctx.rect(-16, -6, 32, 7);
    ctx.clip();
    painter.paint(ctx, art, motion, now, 'aboveImage', this, false);
    ctx.restore();
    data[off + 4] = fx; data[off + 5] = fy; data[off + 6] = paired ? PAIR_PAGE : ARROW_PAGE;
    data[off + 12] = -32; data[off + 13] = -32;
    data[off + 14] = paired ? 56 : 32; data[off + 15] = 34;
    this.x += w; this.row = Math.max(this.row, h);
    this.width = Math.max(this.width, this.x); this.height = Math.max(this.height, this.y + h);
    return true;
  }

  upload(): void {
    const { gl, ctx, width, height } = this;
    this.shared.clear(); this.poses.clear();
    if (!height) return;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, ctx.canvas);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    ctx.resetTransform(); ctx.clearRect(0, 0, width, height);
    this.row = this.x = this.y = this.width = this.height = 0;
  }

  dispose(): void {
    this.ctx.canvas.width = this.ctx.canvas.height = this.discs.width = this.discs.height = 0;
    this.gl.deleteTexture(this.texture);
  }
}
