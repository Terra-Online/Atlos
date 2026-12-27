/// <reference lib="es2021.weakref" />
import type { Sprite } from '@/services/map/core/canvas/canvasMarkerPaint';
import type { MarkerMesh } from './canvasMarkerMesh';
import { ATLAS_SIZE, spriteAtlas, spriteProgram } from './canvasWebGL';

interface Slot {
  x: number; y: number; width: number; height: number; page: number;
  refs: number; version: number; source: WeakRef<HTMLCanvasElement>;
}
interface Page { x: number; y: number; row: number }
interface Upload { slot: Slot; x: number; y: number; width: number; height: number }
interface Sheet { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; x: number; y: number; row: number }
type Paint = (ctx: CanvasRenderingContext2D, x: number, y: number) => void;
export interface PaintRect { x: number; y: number; width: number; height: number }
const MAX_PAGES = 64;
const STRIDE = 11;
const vertexSource = `#version 300 es
precision highp float;
layout(location=0) in vec4 rect;
layout(location=1) in vec4 texRect;
layout(location=2) in vec3 meta;
uniform vec2 viewport;
uniform vec2 origin;
uniform bool flip;
out vec2 uv;
out float opacity;
flat out float page;
void main(){
 vec2 corner=vec2(float(gl_VertexID & 1),float((gl_VertexID >> 1) & 1));
 vec2 position=rect.xy+corner*rect.zw-origin;
 gl_Position=vec4(position/viewport*vec2(2.0,-2.0)+vec2(-1.0,1.0),meta.z,1.0);
 if(flip)gl_Position.y=-gl_Position.y;
 uv=texRect.xy+corner*texRect.zw;opacity=meta.x;page=meta.y;
}`;
const fragmentSource = `#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray atlas;
in vec2 uv;
in float opacity;
flat in float page;
out vec4 color;
void main(){color=texture(atlas,vec3(uv,page))*opacity;if(color.a==0.0)discard;}`;

/** GPU quads reuse the exact Canvas raster sprites; typography and shadows have one source. */
export class CanvasSpriteBatch {
  private atlas!: WebGLTexture;
  private atlasDepth = 1;
  private pages: Page[] = [{ x: 0, y: 0, row: 0 }];
  private slots: Slot[] = [];
  private sources = new WeakMap<HTMLCanvasElement, Slot>();
  private bindings = new WeakMap<object, Slot>();
  private copyFramebuffer: WebGLFramebuffer;
  private uploadTexture: WebGLTexture;
  private uploadWidth = 0;
  private uploadHeight = 0;
  private sheet?: Sheet;
  private pendingUploads: Upload[] = [];
  private program: WebGLProgram;
  private buffer: WebGLBuffer;
  private vao: WebGLVertexArrayObject;
  private compositeBuffer: WebGLBuffer;
  private compositeVao: WebGLVertexArrayObject;
  private compositeBytes = 0;
  private viewport: WebGLUniformLocation | null;
  private origin: WebGLUniformLocation | null;
  private flip: WebGLUniformLocation | null;
  private ratio = 1;
  private components = new Map<Sprite, Slot>();
  private compositeData = new Float32Array(2 * STRIDE);
  compositions = 0;
  private source: HTMLCanvasElement;
  private direct = false;
  private paintX = 0;
  private paintY = 0;
  private paintWidth = 0;
  private paintHeight = 0;
  private skip = false;
  private data = new Float32Array(1024 * STRIDE);
  private bufferBytes = 0;
  private width = 0;
  private height = 0;
  private count = 0;
  private disposed = false;
  private valid = false;
  mesh?: MarkerMesh;
  uploads = 0;
  drawCalls = 0;

  static create(canvas: HTMLCanvasElement, lost: () => void): CanvasSpriteBatch | undefined {
    if (typeof WebGL2RenderingContext === 'undefined' || typeof WeakRef === 'undefined') return undefined;
    const source = document.createElement('canvas');
    const gl = source.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: true, stencil: false, preserveDrawingBuffer: true });
    if (!gl) return undefined;
    const output = canvas.getContext('2d');
    if (!output) { gl.getExtension('WEBGL_lose_context')?.loseContext(); return undefined; }
    try { return new CanvasSpriteBatch(gl, output, lost); }
    catch { gl.getExtension('WEBGL_lose_context')?.loseContext(); return undefined; }
  }
  /** Draw into a renderer's existing color and depth buffers without owning its context. */
  static withDepth(gl: WebGL2RenderingContext): CanvasSpriteBatch {
    return new CanvasSpriteBatch(gl);
  }
  private constructor(readonly gl: WebGL2RenderingContext, private output?: CanvasRenderingContext2D, private lost?: () => void) {
    this.source = gl.canvas as HTMLCanvasElement;
    this.program = spriteProgram(gl, vertexSource, fragmentSource);
    this.viewport = gl.getUniformLocation(this.program, 'viewport');
    this.origin = gl.getUniformLocation(this.program, 'origin');
    this.flip = gl.getUniformLocation(this.program, 'flip');
    this.buffer = gl.createBuffer()!; this.vao = gl.createVertexArray()!;
    this.configure(this.vao, this.buffer);
    this.compositeBuffer = gl.createBuffer()!; this.compositeVao = gl.createVertexArray()!;
    this.configure(this.compositeVao, this.compositeBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.compositeData.byteLength, gl.DYNAMIC_DRAW);
    this.compositeBytes = this.compositeData.byteLength;
    // A stable drawing buffer avoids GPU reallocations when damage changes.
    this.copyFramebuffer = gl.createFramebuffer()!;
    this.uploadTexture = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D, this.uploadTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.atlas = spriteAtlas(gl, 1);
    if (output) {
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.CULL_FACE); gl.disable(gl.DITHER);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.canvas.addEventListener('webglcontextlost', this.contextLost);
    }
  }
  private configure(vao: WebGLVertexArrayObject, buffer: WebGLBuffer): void {
    const gl = this.gl;
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (const [index, size, offset] of [[0, 4, 0], [1, 4, 4], [2, 3, 8]]) {
      gl.enableVertexAttribArray(index); gl.vertexAttribPointer(index, size, gl.FLOAT, false, STRIDE * 4, offset * 4); gl.vertexAttribDivisor(index, 1);
    }
  }
  private contextLost = (event: Event): void => {
    if (this.disposed) return;
    event.preventDefault(); this.lost?.();
  };
  private growAtlas(): void {
    if (this.atlasDepth >= Math.min(MAX_PAGES, this.gl.getParameter(this.gl.MAX_ARRAY_TEXTURE_LAYERS) as number)) throw new Error('Canvas atlas capacity reached');
    const gl = this.gl, old = this.atlas, next = spriteAtlas(gl, this.atlasDepth * 2);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.copyFramebuffer);
    for (let page = 0; page < this.atlasDepth; page++) {
      gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, old, 0, page);
      gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, page, 0, 0, ATLAS_SIZE, ATLAS_SIZE);
    }
    gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, null, 0, 0);
    gl.deleteTexture(old); this.atlas = next; this.atlasDepth *= 2;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  private slot(sprite: Sprite, paint?: Paint): Slot {
    const source = sprite.canvas;
    let slot = this.sources.get(source);
    if (slot?.source.deref() !== source) slot = undefined;
    if (!slot) {
      const width = source.width, height = source.height;
      if (width + 2 > ATLAS_SIZE || height + 2 > ATLAS_SIZE) throw new Error('Canvas sprite exceeds atlas page');
      slot = this.slots.find(candidate => candidate.refs === 0 && candidate.width >= width && candidate.height >= height);
      if (slot) {
        const gl = this.gl;
        // Reuse needs a transparent sampling gutter. Clear on the GPU rather
        // than uploading a new zero-filled pixel array for every pose change.
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.copyFramebuffer);
        gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.atlas, 0, slot.page);
        gl.scissor(slot.x - 1, slot.y - 1, width + 2, height + 2);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
        gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, null, 0, 0);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
        gl.scissor(0, 0, this.paintWidth, this.paintHeight);
        slot.source = new WeakRef(source); slot.version = -1;
      } else {
        let pageIndex = this.pages.length - 1, page = this.pages[pageIndex];
        if (page.x + width + 2 > ATLAS_SIZE) { page.x = 0; page.y += page.row; page.row = 0; }
        if (page.y + height + 2 > ATLAS_SIZE) {
          pageIndex++; if (pageIndex >= this.atlasDepth) this.growAtlas();
          page = { x: 0, y: 0, row: 0 }; this.pages.push(page);
        }
        slot = { x: page.x + 1, y: page.y + 1, width, height, page: pageIndex, refs: 0, version: -1, source: new WeakRef(source) };
        page.x += width + 2; page.row = Math.max(page.row, height + 2); this.slots.push(slot);
      }
      this.sources.set(source, slot);
    }
    if (slot.version !== (sprite.version ?? 0)) {
      if (sprite.parts) {
        this.compose(sprite, slot); slot.version = sprite.version ?? 0; return slot;
      }
      if (sprite.version !== undefined) {
        this.stage(source, slot, paint); slot.version = sprite.version; return slot;
      }
      this.upload(source, this.atlas, slot.page, slot.x, slot.y);
      slot.version = sprite.version ?? 0;
    }
    return slot;
  }
  upload(source: HTMLCanvasElement, atlas: WebGLTexture, page: number, x = 0, y = 0): void {
    const gl = this.gl;
    // DOM premultiplication is supported by 2D uploads. Copy into the array on the GPU,
    // avoiding CPU readback and preserving alpha-correct bilinear sampling at sprite edges.
    gl.bindTexture(gl.TEXTURE_2D, this.uploadTexture);
    this.sizeUpload(source.width, source.height);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.copyFramebuffer);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.uploadTexture, 0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas);
    gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, x, y, page, 0, 0, source.width, source.height);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.uploads++;
  }
  private sizeUpload(width: number, height: number): void {
    if (width <= this.uploadWidth && height <= this.uploadHeight) return;
    this.uploadWidth = Math.max(width, this.uploadWidth); this.uploadHeight = Math.max(height, this.uploadHeight);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA8, this.uploadWidth, this.uploadHeight, 0,
      this.gl.RGBA, this.gl.UNSIGNED_BYTE, null);
  }
  private stage(source: HTMLCanvasElement, slot: Slot, paint?: Paint): void {
    if (!this.sheet) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ATLAS_SIZE;
      const context = canvas.getContext('2d')!;
      context.imageSmoothingEnabled = false;
      this.sheet = { canvas, context, x: 0, y: 0, row: 0 };
    }
    const sheet = this.sheet, width = source.width, height = source.height;
    if (sheet.x + width > ATLAS_SIZE) { sheet.x = 0; sheet.y += sheet.row; sheet.row = 0; }
    if (sheet.y + height > ATLAS_SIZE || this.pendingUploads.length >= 256) this.flushUploads();
    // Copies retain the whole authored sprite, including its native shadow order.
    // One DOM texture upload serves the sheet; the atlas receives exact GPU copies.
    if (paint) {
      const ctx = sheet.context;
      ctx.save(); ctx.beginPath(); ctx.rect(sheet.x, sheet.y, width, height); ctx.clip();
      ctx.imageSmoothingEnabled = true;
      paint(ctx, sheet.x, sheet.y);
      ctx.restore();
    } else sheet.context.drawImage(source, sheet.x, sheet.y);
    slot.refs++;
    this.pendingUploads.push({ slot, x: sheet.x, y: sheet.y, width, height });
    sheet.x += width; sheet.row = Math.max(sheet.row, height);
  }
  private flushUploads(): void {
    if (!this.pendingUploads.length) return;
    const gl = this.gl, sheet = this.sheet!, pending = this.pendingUploads;
    this.pendingUploads = [];
    // Sparse hover/pulse frames upload only their occupied pixels, not a full sheet.
    let width = 0, height = 0;
    for (const upload of pending) {
      width = Math.max(width, upload.x + upload.width); height = Math.max(height, upload.y + upload.height);
    }
    try {
      gl.bindTexture(gl.TEXTURE_2D, this.uploadTexture); this.sizeUpload(width, height);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, sheet.canvas);
      this.uploads++;
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.copyFramebuffer);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.uploadTexture, 0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas);
      for (const { slot, x, y, width, height } of pending) {
        gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, slot.x, slot.y, slot.page, x, y, width, height);
      }
    } finally {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.copyFramebuffer);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      // A staged slot cannot be recycled until its queued copy has completed.
      for (const { slot } of pending) slot.refs--;
      sheet.context.clearRect(0, 0, width, height);
      sheet.x = sheet.y = sheet.row = 0;
    }
  }
  private component(sprite: Sprite): Slot {
    const previous = this.components.get(sprite), slot = this.slot(sprite);
    if (previous !== slot) { if (previous) previous.refs--; slot.refs++; }
    this.components.delete(sprite); this.components.set(sprite, slot);
    if (this.components.size > 256) {
      const oldest = this.components.keys().next().value!;
      this.components.get(oldest)!.refs--; this.components.delete(oldest);
    }
    return slot;
  }
  private compose(sprite: Sprite, target: Slot): void {
    const gl = this.gl, parts = sprite.parts!, pinned: Slot[] = [];
    // Reserve the destination and sources while slot reuse/growth resolves the
    // parts. Component pins are bounded independently of whole-cluster entries.
    target.refs++;
    try {
      for (const part of parts) { const slot = this.component(part); slot.refs++; pinned.push(slot); }
      this.flushUploads();
      if (this.compositeData.length < parts.length * STRIDE) this.compositeData = new Float32Array(parts.length * STRIDE);
      const data = this.compositeData;
      parts.forEach((part, index) => {
        const slot = pinned[index], offset = index * STRIDE;
        data.set([part.x, part.y, part.width, part.height, slot.x / ATLAS_SIZE, slot.y / ATLAS_SIZE,
          part.canvas.width / ATLAS_SIZE, part.canvas.height / ATLAS_SIZE, 1, slot.page, 0], offset);
      });
      gl.bindTexture(gl.TEXTURE_2D, this.uploadTexture); this.sizeUpload(sprite.canvas.width, sprite.canvas.height);
      // Render into the separate 2D scratch texture, never into the sampled
      // array (which would create a WebGL feedback loop). Copy texels afterward.
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.copyFramebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.uploadTexture, 0);
      gl.viewport(0, 0, sprite.canvas.width, sprite.canvas.height);
      gl.scissor(0, 0, sprite.canvas.width, sprite.canvas.height);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program); gl.uniform2f(this.viewport, sprite.width, sprite.height);
      gl.uniform2f(this.origin, sprite.x, sprite.y); gl.uniform1i(this.flip, 1);
      gl.bindVertexArray(this.compositeVao); gl.bindBuffer(gl.ARRAY_BUFFER, this.compositeBuffer);
      if (this.compositeBytes < data.byteLength) {
        gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW); this.compositeBytes = data.byteLength;
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.subarray(0, parts.length * STRIDE));
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, parts.length); this.drawCalls++; this.compositions++;
      gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, target.x, target.y, target.page, 0, 0, sprite.canvas.width, sprite.canvas.height);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    } finally {
      target.refs--; for (const slot of pinned) slot.refs--;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(this.vao); gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    }
  }
  release(key: object): void {
    if (!this.slots.length) return;
    const slot = this.bindings.get(key);
    if (slot) { slot.refs--; this.bindings.delete(key); }
  }
  dropMesh(): void {
    this.mesh?.dispose();
    this.mesh = undefined;
  }
  get display(): HTMLCanvasElement { return this.direct ? this.source : this.output!.canvas; }
  get presenting(): boolean { return this.direct; }

  clearDisplay(): void {
    const gl = this.gl;
    if (this.direct) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    } else this.output?.clearRect(0, 0, this.width, this.height);
  }

  get nativeSize(): boolean { return this.source.width === this.width && this.source.height === this.height; }
  /** Repack live slots after a region retires, only if at least half the atlas can be released. */
  compact(): void {
    if (this.atlasDepth < 2 || this.disposed || this.mesh) return;
    this.flushUploads();
    const live = this.slots.flatMap(slot => {
      const source = slot.refs > 0 ? slot.source.deref() : undefined;
      return source ? [{ slot, source }] : [];
    });
    const pages: Page[] = [{ x: 0, y: 0, row: 0 }];
    const placements = live.map(({ slot, source }) => {
      let page = pages[pages.length - 1];
      const width = source.width, height = source.height;
      if (page.x + width + 2 > ATLAS_SIZE) { page.x = 0; page.y += page.row; page.row = 0; }
      if (page.y + height + 2 > ATLAS_SIZE) { page = { x: 0, y: 0, row: 0 }; pages.push(page); }
      const placement = { slot, source, x: page.x + 1, y: page.y + 1, page: pages.length - 1, width, height };
      page.x += width + 2; page.row = Math.max(page.row, height + 2);
      return placement;
    });
    const depth = 2 ** Math.ceil(Math.log2(pages.length));
    if (depth * 2 > this.atlasDepth) return;
    const gl = this.gl, old = this.atlas, next = spriteAtlas(gl, depth);
    const sources = new WeakMap<HTMLCanvasElement, Slot>();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.copyFramebuffer);
    for (const placement of placements) {
      const { slot, source, x, y, page, width, height } = placement;
      gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, old, 0, slot.page);
      gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, x, y, page, slot.x, slot.y, width, height);
      Object.assign(slot, { x, y, page, width, height });
      sources.set(source, slot);
    }
    gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, null, 0, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteTexture(old);
    this.atlas = next; this.atlasDepth = depth; this.sources = sources;
    this.pages = pages; this.slots = live.map(({ slot }) => slot);
  }
  private reserveInstances(expected: number): void {
    const gl = this.gl;
    if (this.data.length < expected * STRIDE) this.data = new Float32Array(2 ** Math.ceil(Math.log2(expected * STRIDE)));
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    if (this.bufferBytes !== this.data.byteLength) {
      gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW); this.bufferBytes = this.data.byteLength;
    }
  }
  begin(width: number, height: number, ratio: number, expected: number, dirty?: PaintRect, direct = false): void {
    const gl = this.gl;
    this.flushUploads();
    this.count = 0; this.uploads = 0; this.drawCalls = 0; this.compositions = 0; this.ratio = ratio;
    this.reserveInstances(expected);
    if (width !== this.width || height !== this.height) {
      this.width = width; this.height = height; this.valid = false;
      if (this.output) {
        if (this.source.width !== width) this.source.width = width;
        if (this.source.height !== height) this.source.height = height;
        // Browsers can reduce either dimension or the total pixel area. Give drawImage
        // an intrinsic source size that agrees with the pixels WebGL actually allocated.
        const allocatedWidth = gl.drawingBufferWidth, allocatedHeight = gl.drawingBufferHeight;
        if (this.source.width !== allocatedWidth) this.source.width = allocatedWidth;
        if (this.source.height !== allocatedHeight) this.source.height = allocatedHeight;
        if (!allocatedWidth || !allocatedHeight || this.source.width !== gl.drawingBufferWidth
          || this.source.height !== gl.drawingBufferHeight) throw new Error('Canvas drawing buffer unavailable');
      }
    }
    const next = direct && this.nativeSize;
    if (next !== this.direct) {
      this.direct = next;
      this.valid = false;
      if (!next && this.output) {
        this.output.canvas.width = width; this.output.canvas.height = height;
      }
    }
    const partial = dirty && this.valid;
    this.paintX = partial ? Math.max(0, Math.min(width, Math.floor(dirty.x * ratio))) : 0;
    this.paintY = partial ? Math.max(0, Math.min(height, Math.floor(dirty.y * ratio))) : 0;
    const right = partial ? Math.max(0, Math.min(width, Math.ceil((dirty.x + dirty.width) * ratio))) : width;
    const bottom = partial ? Math.max(0, Math.min(height, Math.ceil((dirty.y + dirty.height) * ratio))) : height;
    const paintWidth = right - this.paintX, paintHeight = bottom - this.paintY;
    this.paintWidth = paintWidth; this.paintHeight = paintHeight;
    this.skip = paintWidth <= 0 || paintHeight <= 0;
    if (this.skip) return;
    if (!this.output) {
      gl.activeTexture(gl.TEXTURE0);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.enable(gl.SCISSOR_TEST);
  }
  bind(key: object, sprite: Sprite, paint?: Paint): Slot {
    const previous = this.bindings.get(key);
    if (previous && previous.source.deref() !== sprite.canvas) this.release(key);
    const slot = this.slot(sprite, paint);
    if (this.bindings.get(key) !== slot) { slot.refs++; this.bindings.set(key, slot); }
    return slot;
  }
  add(key: object, sprite: Sprite, x: number, y: number, alpha: number, depth = 0): void {
    if (this.skip) return;
    if (this.count * STRIDE >= this.data.length) throw new Error('Canvas instance buffer overflow');
    const slot = this.bind(key, sprite);
    const offset = this.count++ * STRIDE, data = this.data;
    data[offset] = x + sprite.x; data[offset + 1] = y + sprite.y; data[offset + 2] = sprite.width; data[offset + 3] = sprite.height;
    data[offset + 4] = slot.x / ATLAS_SIZE; data[offset + 5] = slot.y / ATLAS_SIZE;
    data[offset + 6] = sprite.canvas.width / ATLAS_SIZE; data[offset + 7] = sprite.canvas.height / ATLAS_SIZE;
    data[offset + 8] = alpha; data[offset + 9] = slot.page;
    data[offset + 10] = depth;
  }
  private drawRect(x: number, y: number, width: number, height: number): void {
    const gl = this.gl;
    // Keep the full projection and scissor at the actual destination. Clipping
    // triangles at a translated framebuffer edge perturbs interpolated UVs.
    // A clamped drawing buffer still needs the smaller per-chunk projection.
    if (this.output && this.source.width === this.width && this.source.height === this.height) {
      gl.viewport(0, 0, this.width, this.height);
      gl.scissor(x, this.height - y - height, width, height);
      gl.uniform2f(this.viewport, this.width / this.ratio, this.height / this.ratio);
      gl.uniform2f(this.origin, 0, 0);
    } else {
      gl.viewport(0, 0, width, height);
      gl.scissor(0, 0, width, height);
      gl.uniform2f(this.viewport, width / this.ratio, height / this.ratio);
      gl.uniform2f(this.origin, x / this.ratio, y / this.ratio);
    }
    if (this.output) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    if (this.mesh) {
      const damage = { x, y, width, height };
      const viewport = this.nativeSize ? { x: 0, y: 0, width: this.width, height: this.height } : damage;
      this.drawCalls += this.mesh.draw(viewport, damage, this.ratio);
      gl.useProgram(this.program); gl.bindVertexArray(this.vao);
    }
    if (this.count) { gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count); this.drawCalls++; }
  }
  private uploadInstances(): void {
    this.flushUploads();
    const gl = this.gl;
    if (gl.isContextLost()) throw new Error('Canvas graphics context lost');
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas);
    gl.useProgram(this.program); gl.uniform1i(this.flip, 0); gl.bindVertexArray(this.vao);
    if (this.count) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer); gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data.subarray(0, this.count * STRIDE));
    }
  }
  private present(ctx: CanvasRenderingContext2D, rect: PaintRect, offsetX = 0, offsetY = 0): void {
    const right = rect.x + rect.width, bottom = rect.y + rect.height;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'copy'; ctx.filter = 'none';
    // Keep CSS projection and sprite density identical across all chunks. Clip each
    // copy separately so transparent pixels clear only that piece of the retained image.
    for (let y = rect.y; y < bottom; y += this.source.height) {
      const height = Math.min(this.source.height, bottom - y), dy = y - offsetY;
      for (let x = rect.x; x < right; x += this.source.width) {
        const width = Math.min(this.source.width, right - x), dx = x - offsetX;
        this.drawRect(x, y, width, height);
        ctx.save(); ctx.beginPath();
        ctx.rect(dx, dy, width, height);
        ctx.clip();
        const native = this.source.width === this.width && this.source.height === this.height;
        ctx.drawImage(this.source, native ? x : 0, native ? y : this.source.height - height, width, height, dx, dy, width, height);
        ctx.restore();
      }
    }
    ctx.restore();
  }
  end(): void {
    if (this.skip) return;
    this.uploadInstances();
    if (!this.output) {
      const gl = this.gl;
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(false);
      this.drawRect(this.paintX, this.paintY, this.paintWidth, this.paintHeight);
    } else if (this.direct) {
      // Keep unchanged pixels in the WebGL drawing buffer. The clipped copy
      // path remains available for clamped buffers and Canvas2D order replay.
      this.drawRect(this.paintX, this.paintY, this.paintWidth, this.paintHeight);
      this.valid = true;
    } else {
      this.present(this.output, { x: this.paintX, y: this.paintY, width: this.paintWidth, height: this.paintHeight });
      this.valid = true;
    }
    this.gl.disable(this.gl.SCISSOR_TEST);
  }
  /** Replay a different order into a local 2D tile without resizing or
   * re-uploading the atlas. Shared-depth 3D batches never replay. */
  paintCrop(ctx: CanvasRenderingContext2D, rect: PaintRect, expected: number, add: () => void): void {
    if (!this.output || !this.valid) return;
    const savedCount = this.count, savedSkip = this.skip, gl = this.gl;
    this.count = 0; this.skip = false;
    try {
      this.reserveInstances(expected); add(); this.uploadInstances();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.enable(gl.SCISSOR_TEST);
      this.present(ctx, rect, rect.x, rect.y);
    } finally {
      this.count = savedCount; this.skip = savedSkip;
      gl.disable(gl.SCISSOR_TEST);
    }
  }
  readPixels(x: number, y: number, width: number, height: number): Uint8ClampedArray {
    if (!this.output) throw new Error('Canvas sprite batch has no 2D output');
    if (this.direct) {
      // Diagnostics only. Keep the public straight-alpha, top-down convention.
      const ctx = this.output;
      if (ctx.canvas.width !== this.width) ctx.canvas.width = this.width;
      if (ctx.canvas.height !== this.height) ctx.canvas.height = this.height;
      ctx.save(); ctx.globalCompositeOperation = 'copy'; ctx.drawImage(this.source, 0, 0); ctx.restore();
    }
    return this.output.getImageData(x, y, width, height).data;
  }
  get stats() { return { backend: 'webgl2', direct: this.direct, instances: this.count + (this.mesh?.instances ?? 0),
    images: this.mesh?.imageCount, drawCalls: this.drawCalls, uploads: this.uploads, compositions: this.compositions,
    presentedPixels: this.skip ? 0 : this.paintWidth * this.paintHeight, viewportPixels: this.width * this.height,
    atlasPages: this.atlasDepth + (this.mesh?.pages ?? 0),
    atlasBytes: (this.atlasDepth + (this.mesh?.pages ?? 0)) * ATLAS_SIZE * ATLAS_SIZE * 4 }; }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dropMesh();
    const gl = this.gl; gl.canvas.removeEventListener('webglcontextlost', this.contextLost);
    gl.deleteTexture(this.atlas); gl.deleteTexture(this.uploadTexture); gl.deleteBuffer(this.buffer); gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.compositeBuffer); gl.deleteVertexArray(this.compositeVao);
    gl.deleteProgram(this.program); gl.deleteFramebuffer(this.copyFramebuffer);
    this.pendingUploads = [];
    if (this.sheet) { this.sheet.canvas.width = this.sheet.canvas.height = 0; this.sheet = undefined; }
    this.slots = []; this.pages = []; this.data = new Float32Array(); this.components.clear(); this.compositeData = new Float32Array(); this.sources = new WeakMap(); this.bindings = new WeakMap();
    if (this.output) gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
