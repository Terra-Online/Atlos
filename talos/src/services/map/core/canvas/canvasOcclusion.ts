import { curves, ease } from './canvasMarkerMotion';
import type { PaintRect } from './canvasSpriteBatch';

type Layer<T> = { top: T | undefined; weight: number };

/** Retarget from the displayed mix, not the previous destination. All layers
 * remain live: an interruption does not freeze a pulse, opacity or badge. */
export class HoverOrder<T> {
  top?: T;
  private from: Layer<T>[] = [];
  private start = 0;
  private duration = 0;

  snap(top?: T): void { this.top = top; this.from = []; }

  active(now: number): boolean { return this.from.length > 0 && now < this.start + this.duration; }

  layers(now: number): Layer<T>[] {
    if (!this.active(now)) return [{ top: this.top, weight: 1 }];
    const progress = ease((now - this.start) / this.duration, curves.easeOut);
    const layers = this.from.map(({ top, weight }) => ({ top, weight: weight * (1 - progress) }));
    const target = layers.find(layer => layer.top === this.top);
    if (target) target.weight += progress;
    else layers.push({ top: this.top, weight: progress });
    return layers;
  }

  retarget(top: T | undefined, now: number): boolean {
    if (top === this.top) return false;
    // Trim sub-byte tails on retarget so a long pointer sweep does not retain
    // a replay for every previously hovered icon.
    const from = this.layers(now).filter(layer => layer.weight >= 0.5 / 255);
    const total = from.reduce((sum, layer) => sum + layer.weight, 0);
    for (const layer of from) layer.weight /= total;
    this.top = top; this.from = from; this.start = now; this.duration = top === undefined ? 140 : 110;
    return true;
  }
}

const context = () => document.createElement('canvas').getContext('2d')!;

/** Two small reusable rasters, shared by both marker backends. Rects are in
 * backing pixels so the crop is copied 1:1 even at a fractional DPR. */
export class OcclusionComposite {
  private blend = context();
  private sample = context();

  paint<T>(output: CanvasRenderingContext2D, rect: PaintRect, layers: Layer<T>[],
    render: (target: CanvasRenderingContext2D, top: T | undefined) => void): void {
    const { x, y, width, height } = rect;
    const blend = this.blend, sample = this.sample;
    for (const ctx of [blend, sample]) {
      if (ctx.canvas.width < width) ctx.canvas.width = width;
      if (ctx.canvas.height < height) ctx.canvas.height = height;
    }
    let total = 0;
    for (const { top, weight } of layers) {
      if (!weight) continue;
      if (!total) render(blend, top);
      else {
        const step = Math.round(255 * weight / (total + weight));
        if (step === 255) render(blend, top);
        else if (step) {
          render(sample, top);
          // Complementary RGBA byte weights preserve equal premultiplied pixels.
          // Source-over here would make even an opaque overlap briefly transparent.
          blend.globalCompositeOperation = 'copy'; blend.globalAlpha = (255 - step) / 255;
          blend.drawImage(blend.canvas, 0, 0, width, height, 0, 0, width, height);
          blend.globalCompositeOperation = 'lighter'; blend.globalAlpha = step / 255;
          blend.drawImage(sample.canvas, 0, 0, width, height, 0, 0, width, height);
          blend.globalCompositeOperation = 'source-over'; blend.globalAlpha = 1;
        }
      }
      total += weight;
    }
    if (!total) return;
    output.save(); output.setTransform(1, 0, 0, 1, 0, 0);
    output.beginPath(); output.rect(x, y, width, height); output.clip();
    output.globalCompositeOperation = 'copy'; output.globalAlpha = 1;
    output.drawImage(blend.canvas, 0, 0, width, height, x, y, width, height);
    output.restore(); output.beginPath();
  }
}
