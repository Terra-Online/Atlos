import { buildCoverage, type Coverage, type CoverageInput } from './canvasCoverage';
import CoverageWorker from './canvasCoverage.worker?worker&inline';

const REACH = 4;

/** A worker stays at most one zoom level ahead of the camera in either
 * direction. Only the initial interval is required on the calling thread.
 * Missing, stale or unsupported bands always draw the full scene. */
export class CoverageBands {
  private bands = new Map<number, Coverage>();
  private worker?: Worker;
  private pending?: number;
  private current = 0;

  constructor(scene: CoverageInput, private scale: number) {
    const initial = buildCoverage(scene, scale);
    this.bands.set(0, initial);
    if (initial.retained > scene.opaque.length * .95 || typeof Worker === 'undefined') return;
    try {
      // Production scripts come from the asset CDN. A standalone worker URL
      // there is cross-origin with the map document.
      const worker = this.worker = new CoverageWorker();
      worker.onmessage = ({ data }: MessageEvent<Coverage>) => {
        if (this.pending === undefined || worker !== this.worker) return;
        if (Math.abs(this.pending - this.current) <= REACH) this.bands.set(this.pending, data);
        this.pending = undefined;
        this.request();
      };
      worker.onerror = () => this.dispose();
      this.request(scene);
    } catch { this.dispose(); }
  }

  private request(scene?: CoverageInput): void {
    if (!this.worker || this.pending !== undefined) return;
    for (let i = 0; i <= REACH * 2; i++) {
      const index = this.current + (i % 2 ? -(i + 1) / 2 : i / 2);
      if (this.bands.has(index)) continue;
      this.pending = index;
      this.worker.postMessage({ scene, scale: this.scale * 2 ** (index / 4) });
      return;
    }
  }

  at(scale: number): Coverage | undefined {
    const level = Math.round(Math.log2(scale / this.scale) * 4);
    if (this.worker && level !== this.current) {
      this.current = level;
      for (const key of this.bands.keys()) if (Math.abs(key - level) > REACH) this.bands.delete(key);
      this.request();
    }
    return this.bands.get(level);
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = undefined;
  }
}
