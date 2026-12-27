import type { Promotion } from './canvasHoverBlend';
import type { Coverage } from './canvasCoverage';
import { CoverageBands } from './canvasCoverageBands';
import type { MarkerImages } from './canvasMarkerImages';
import { MarkerMaterials } from './canvasMarkerMaterials';
import type { MarkerArt, MarkerPainter } from './canvasMarkerPaint';
import { visibilityDuration, type MarkerMotion } from './canvasMarkerMotion';
import type { CanvasSpriteBatch, PaintRect } from './canvasSpriteBatch';
import type { MeshShaders, Uniforms } from './canvasMarkerShaders';

interface Point { x: number; y: number }
export interface MeshEntry {
  art: MarkerArt;
  visible?: boolean;
  base: Point;
  motion: MarkerMotion;
  opacity: number;
  meshIndex?: number;
  onscreen?: boolean;
}

const STRIDE = 6;
const LOCAL = STRIDE + 4 + 3;

/**
 * Retain map coordinates and compact icon texels on the GPU for large scenes.
 * Only the per-instance style index changes during a lasso. The regular batch
 * still owns presentation, promoted markers, animation uploads and fallback.
 */
export class MarkerMesh {
  private order?: { top: MeshEntry | undefined; weight: number }[];
  private vao: WebGLVertexArrayObject;
  private promoted: WebGLVertexArrayObject;
  private geometry: WebGLBuffer;
  private crops: WebGLBuffer;
  private opaque: Uint8Array;
  private fixedDiscs = true;
  private depth?: { width: number; height: number; ratio: number };
  private state: WebGLBuffer;
  private localVao: WebGLVertexArrayObject;
  private localBuffer: WebGLBuffer;
  private localData = new Float32Array(LOCAL * 256);
  private vertices: Float32Array;
  private local?: { x: number; y: number; right: number; bottom: number; count: number };
  private materials: MarkerMaterials;
  private pending = new Set<MeshEntry>();
  private styles: Float32Array;
  private coordinates: Float64Array;
  private inside: Uint8Array;
  private updatedAt = NaN;
  private coverage?: CoverageBands;
  private coveredAfter = 0;
  private band?: Coverage;
  private changed = false;
  private scale = 1;
  private origin: Point = { x: 0, y: 0 };
  private hover = -1;
  private focus = -1;
  get pages() { return this.images.pages; }
  get imageCount() { return this.images.count; }

  constructor(private gl: WebGL2RenderingContext, private batch: CanvasSpriteBatch,
    private painter: MarkerPainter, private entries: MeshEntry[], private images: MarkerImages,
    private shaders: MeshShaders) {
    this.vao = gl.createVertexArray()!;
    this.promoted = gl.createVertexArray()!;
    this.crops = gl.createBuffer()!;
    this.opaque = new Uint8Array(entries.length);
    this.geometry = gl.createBuffer()!; this.state = gl.createBuffer()!;
    this.localVao = gl.createVertexArray()!;
    this.localBuffer = gl.createBuffer()!;
    this.bindLocal(0); gl.bindVertexArray(null);
    this.vertices = new Float32Array(entries.length * STRIDE);
    this.materials = new MarkerMaterials(gl, batch, painter, entries.length);
    this.styles = new Float32Array(entries.length * 2);
    this.coordinates = new Float64Array(entries.length * 3);
    this.inside = new Uint8Array(entries.length);
  }

  initialize(scale: number, now: number): void {
    const { gl, entries, painter } = this;
    const data = this.vertices;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i], art = entry.art;
      const tile = this.images.get(art);
      if (!painter.isArtReady(art)) {
        this.pending.add(entry);
        if (entry.visible) { painter.preload(art.image); painter.preload(art.subImage); }
      } else this.images.queue(tile);
      const offset = i * STRIDE, point = entry.base;
      this.coordinates[i * 3] = point.x; this.coordinates[i * 3 + 1] = point.y;
      this.coordinates[i * 3 + 2] = art.subImage ? 66 : 38;
      this.inside[i] = +!!entry.onscreen;
      data[offset] = point.x; data[offset + 1] = point.y;
      data[offset + 2] = tile.x; data[offset + 3] = tile.y;
      data[offset + 4] = tile.page; data[offset + 5] = art.noFrame ? -25 : 16;
      this.opaque[i] = +(!art.noFrame && entry.opacity === 1 && entry.motion.alpha.value(now) === 1
        && !entry.motion.alpha.active(now) && !entry.motion.state?.disappearing);
      if (!art.noFrame && !this.opaque[i]) this.fixedDiscs = false;
      if (this.opaque[i] && entry.motion.state?.appearing)
        this.coveredAfter = Math.max(this.coveredAfter, entry.motion.fadeStart + visibilityDuration);
      entry.meshIndex = i;
      this.styles[2 * i] = this.materials.assign(art, entry.motion, now);
      this.styles[2 * i + 1] = this.pending.has(entry) ? 0 : entry.opacity;
    }
    if (entries.length >= 8192) {
      this.shaders.prepareSettled();
      this.coverage = new CoverageBands({ coordinates: this.coordinates, opaque: this.opaque }, scale);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.crops);
    gl.bufferData(gl.ARRAY_BUFFER, entries.length * 4, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.geometry); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.state); gl.bufferData(gl.ARRAY_BUFFER, this.styles, gl.DYNAMIC_DRAW);
    this.bind(this.vao, 0);
    gl.bindVertexArray(null);
  }

  private bindLocal(first: number) {
    const gl = this.gl;
    gl.bindVertexArray(this.localVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.localBuffer);
    for (const [index, size, offset] of [[0, 2, 0], [1, 4, 2], [2, 4, 6], [3, 3, STRIDE + 4]]) {
      gl.enableVertexAttribArray(index); gl.vertexAttribPointer(index, size, gl.FLOAT, false, LOCAL * 4, (offset + first * LOCAL) * 4);
      gl.vertexAttribDivisor(index, 1);
    }
  }

  private bind(vao: WebGLVertexArrayObject, first: number) {
    const gl = this.gl;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.geometry);
    for (const [index, size, offset] of [[0, 2, 0], [1, 4, 2]]) {
      gl.enableVertexAttribArray(index); gl.vertexAttribPointer(index, size, gl.FLOAT, false, STRIDE * 4, (offset + first * STRIDE) * 4);
      gl.vertexAttribDivisor(index, 1);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.crops);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.BYTE, false, 4, 4 * first); gl.vertexAttribDivisor(2, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.state);
    gl.enableVertexAttribArray(3); gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 8, first * 8); gl.vertexAttribDivisor(3, 1);
  }

  /** The shader projects the marker centers. Only viewport crossings require
   * a Leaflet notification, so don't rewrite every JS object on every zoom. */
  viewport(scale: number, x: number, y: number, width: number, height: number, cross: (index: number, inside: boolean) => void): void {
    const { coordinates: p, inside } = this;
    for (let i = 0, offset = 0; i < inside.length; i++, offset += 3) {
      const dx = p[offset] * scale - x, dy = p[offset + 1] * scale - y;
      const next = dx + p[offset + 2] > 0 && dx < width + 38 && dy > -42 && dy < height + 54;
      if (inside[i] !== +next) {
        inside[i] = +next;
        if (next && this.pending.size && this.pending.has(this.entries[i])) {
          const art = this.entries[i].art;
          this.painter.preload(art.image, 'high'); this.painter.preload(art.subImage, 'high');
        }
        cross(i, next);
      }
    }
  }

  loaded(entry: MeshEntry): void {
    if (!this.pending.has(entry) || !this.painter.isArtReady(entry.art)) return;
    this.pending.delete(entry);
    this.images.queue(this.images.get(entry.art));
    this.styles[2 * entry.meshIndex! + 1] = entry.opacity;
    this.changed = true;
  }

  change(entry: MeshEntry, now: number): void {
    const i = entry.meshIndex;
    if (i === undefined || this.entries[i] !== entry) return;
    const motion = entry.motion, off = 2 * i;
    this.styles[off] = this.materials.assign(entry.art, motion, now, this.styles[off]);
    this.styles[off + 1] = this.pending.has(entry) ? 0 : entry.opacity;
    this.changed = true;
    if (this.opaque[i] && motion.state?.appearing)
      this.coveredAfter = Math.max(this.coveredAfter, motion.fadeStart + visibilityDuration);
    if (this.opaque[i] && (entry.opacity < 1 || motion.alpha.value(now) < 1 || motion.alpha.target < 1
      || motion.state?.disappearing)) {
      this.opaque[i] = 0;
      this.coverage?.dispose(); this.coverage = undefined;
    }
  }

  setOrder(layers?: typeof this.order): boolean {
    this.order = layers && layers.length <= this.shaders.blend.capacity ? layers : undefined;
    return !!this.order;
  }

  invalidate(reason: 'font' | 'companion'): void {
    this.materials.invalidate(reason);
    this.updatedAt = NaN;
  }

  prepare(now: number, scale: number, origin: Point, hover?: MeshEntry, focus?: MeshEntry): void {
    if (this.scale !== scale || this.origin.x !== origin.x || this.origin.y !== origin.y) this.depth = undefined;
    this.scale = scale; this.origin = origin;
    // Build bounds for the settled scene while it fades in. None of the
    // pending opaque discs may occlude earlier pixels until the final pose.
    this.images.flush(this.batch);
    const band = !this.pending.size && now >= this.coveredAfter ? this.coverage?.at(scale) : undefined;
    if (band !== this.band) {
      this.band = band; this.local = undefined; this.depth = undefined;
      if (band) {
        this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.crops);
        this.gl.bufferSubData(this.gl.ARRAY_BUFFER, 0, band.cuts);
      }
    }
    this.hover = this.order ? -1 : hover?.meshIndex ?? -1; this.focus = focus?.meshIndex ?? -1;
    if (this.hover >= 0 || this.focus >= 0) this.depth = undefined;
    if (this.updatedAt !== now || this.changed) {
      this.local = undefined;
      this.materials.update(now);
    }
    this.updatedAt = now;
    if (this.changed) {
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, this.state);
      this.gl.bufferSubData(this.gl.ARRAY_BUFFER, 0, this.styles);
      this.changed = false;
    }
  }

  get clipped() { return !!this.band; }
  get instances() { return this.band?.retained ?? this.entries.length; }

  // Reuse a compact run for all the hover-order replays inside one damaged
  // rectangle. Keep original order IDs so excluding a promoted point is exact.
  private subset(rect: PaintRect, ratio: number): number {
    const x = rect.x / ratio, y = rect.y / ratio;
    const right = (rect.x + rect.width) / ratio, bottom = (rect.y + rect.height) / ratio;
    const { local, gl, vertices: v, styles, scale, origin } = this;
    const cuts = this.band?.cuts;
    gl.bindVertexArray(this.localVao);
    if (local && local.x <= x && local.y <= y && local.right >= right && local.bottom >= bottom) return local.count;
    const left = (x + origin.x - 66) / scale, top = (y + origin.y - 42) / scale;
    const end = (right + origin.x + 38) / scale, last = (bottom + origin.y + 54) / scale;
    let count = 0, data = this.localData;
    for (let i = 0, off = 0; off < v.length; i++, off += STRIDE) {
      if (v[off] < left || v[off] > end || v[off + 1] < top || v[off + 1] > last
        || (cuts && cuts[4 * i] >= cuts[4 * i + 2])) continue;
      const dest = count * LOCAL;
      if (dest === data.length) {
        const next = new Float32Array(data.length * 2);
        next.set(data);
        this.localData = data = next;
      }
      for (let j = 0; j < STRIDE; j++) data[dest + j] = v[off + j];
      if (cuts) for (let j = 0; j < 4; j++) data[dest + STRIDE + j] = cuts[4 * i + j];
      data[dest + LOCAL - 3] = styles[2 * i]; data[dest + LOCAL - 2] = styles[2 * i + 1];
      data[dest + LOCAL - 1] = i - count;
      count++;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.localBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, count * LOCAL), gl.STREAM_DRAW);
    this.local = { x, y, right, bottom, count };
    return count;
  }

  /** Both rectangles are in backing pixels. Retain fractional CSS positions
   * until the final projection, including on clamped drawing buffers. */
  draw(viewport: PaintRect, damage: PaintRect, ratio: number): number {
    const { gl, shaders } = this;
    const settled = this.clipped && !this.materials.animated;
    const u = shaders.bind(settled);
    gl.bindVertexArray(this.vao);
    const count = damage.width * damage.height < viewport.width * viewport.height * (this.depth ? .06 : .2)
      ? this.subset(damage, ratio) : this.entries.length;
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.images.texture);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.materials.texture);
    if (!settled) {
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.materials.masks.texture);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1f(u.scale, this.scale); gl.uniform1f(u.spacing, 1.98 / this.entries.length);
    gl.uniform2f(u.viewport, viewport.width / ratio, viewport.height / ratio);
    gl.uniform2f(u.origin, this.origin.x + viewport.x / ratio, this.origin.y + viewport.y / ratio);
    gl.uniform2f(u.exclude, this.hover, this.focus);
    gl.uniform1i(u.clipped, this.clipped ? 1 : 0);
    let calls = 1;
    if (shaders.depth) {
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
      if (this.depth?.width !== viewport.width || this.depth.height !== viewport.height || this.depth.ratio !== ratio) {
        this.drawDepth(u, count, viewport, damage, ratio);
        calls++;
      }
      gl.depthMask(false);
    }
    gl.uniform1i(u.prepass, 0);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.disable(gl.DEPTH_TEST);
    if (this.hover >= 0 || this.focus >= 0) {
      gl.uniform2f(u.exclude, -1, -1); gl.uniform1i(u.clipped, 0);
      for (const i of this.focus === this.hover ? [this.hover] : [this.focus, this.hover]) {
        if (i < 0) continue;
        this.bind(this.promoted, i);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1); calls++;
      }
    }
    return calls + this.drawOrder(viewport, damage, ratio, u);
  }

  // A lasso changes border, arrow and companion artwork without moving
  // the opaque discs. Only retain a complete, native-size depth buffer for
  // a band whose framed points are all still fully opaque. Changes to their
  // opacity retire the band in change(), including interrupted fades.
  private drawDepth(u: Uniforms, count: number, viewport: PaintRect, damage: PaintRect, ratio: number): void {
    const { gl } = this;
    this.depth = undefined;
    if (this.band && this.fixedDiscs && this.hover < 0 && this.focus < 0 && this.batch.nativeSize
      && count === this.entries.length) {
      this.depth = { width: viewport.width, height: viewport.height, ratio };
      gl.scissor(0, 0, viewport.width, viewport.height);
    }
    gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.colorMask(false, false, false, false);
    gl.uniform1i(u.prepass, 1);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 8, count);
    gl.colorMask(true, true, true, true);
    if (this.depth) gl.scissor(damage.x, viewport.height - damage.y - damage.height, damage.width, damage.height);
  }

  private drawOrder(viewport: PaintRect, damage: PaintRect, ratio: number, u: Uniforms): number {
    if (!this.order) return 0;
    const gl = this.gl, layers: Promotion[] = [];
    for (const { top, weight } of this.order) {
      const index = top?.meshIndex;
      if (!top || index === undefined || this.entries[index] !== top || index === this.focus || weight <= 0) continue;
      layers.push({ index, weight, x: top.base.x * this.scale - this.origin.x, y: top.base.y * this.scale - this.origin.y });
    }
    if (!layers.length) return 0;
    const n = this.subset(damage, ratio);
    let calls = 0;
    const single = (i: number) => {
      gl.uniform2f(u.exclude, -1, -1); gl.uniform1i(u.clipped, 0);
      this.bind(this.promoted, i); gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1); calls++;
    };
    this.shaders.blend.draw(layers, damage, viewport.width, viewport.height, ratio, (index, above) => {
      if (!above) { single(index); return; }
      // Suffix of the original paint order, plus the promoted keyboard focus.
      let lo = 0, hi = n;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (mid + this.localData[(mid + 1) * LOCAL - 1] <= index) lo = mid + 1;
        else hi = mid;
      }
      if (lo < n) {
        this.bindLocal(lo);
        gl.uniform2f(u.exclude, this.focus - lo, -1); gl.uniform1i(u.clipped, this.clipped ? 1 : 0);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n - lo); calls++;
      }
      if (this.focus >= 0) single(this.focus);
    });
    this.bindLocal(0);
    return calls + 2;
  }

  dispose(): void {
    const gl = this.gl;
    this.coverage?.dispose(); gl.deleteBuffer(this.crops);
    this.materials.dispose();
    gl.deleteBuffer(this.geometry); gl.deleteBuffer(this.state);
    gl.deleteVertexArray(this.localVao); gl.deleteBuffer(this.localBuffer);
    gl.deleteVertexArray(this.vao); gl.deleteVertexArray(this.promoted);
  }
}
