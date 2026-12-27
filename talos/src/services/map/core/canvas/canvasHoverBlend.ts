import { spriteProgram } from './canvasWebGL';
import type { PaintRect } from './canvasSpriteBatch';

const LIMIT = 32;

const vertex = `#version 300 es
void main() {
  gl_Position=vec4(float((gl_VertexID<<1)&2)*2.-1.,float(gl_VertexID&2)*2.-1.,0.,1.);
}`;

const fragment = `#version 300 es
precision highp float;
uniform highp sampler2D samples;
uniform vec3 layers[${LIMIT}];
uniform int count, columns;
uniform ivec2 size;
uniform bool subtract;
out vec4 color;
void main() {
  vec3 delta=vec3(0.);
  for(int i=0;i<count;++i) {
    ivec2 p=ivec2(gl_FragCoord.xy)-ivec2(layers[i].xy);
    if(any(lessThan(p,ivec2(0)))||any(greaterThanEqual(p,size)))continue;
    p+=ivec2((i%columns)*2,i/columns)*size;
    vec4 above=texelFetch(samples,p,0);
    vec4 icon=texelFetch(samples,p+ivec2(size.x,0),0);
    delta+=layers[i].z*(subtract?above.rgb*icon.a:icon.rgb*above.a);
  }
  color=vec4(delta,0.);
}`;

export interface Promotion { index: number; x: number; y: number; weight: number }

/**
 * For a premultiplied marker A and the stack U above it, moving A to
 * the front changes the composite by A * U.a - U * A.a. Background and
 * output alpha cancel. Each interrupted hover therefore needs only two
 * icon-sized samples, even when thousands of markers overlap behind it.
 */
export class HoverBlend {
  private program: WebGLProgram;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private framebuffer: WebGLFramebuffer;
  private texture: WebGLTexture;
  private data = new Float32Array(LIMIT * 3);
  private columns: number;
  private width: number;
  private height: number;
  readonly capacity: number;

  constructor(private gl: WebGL2RenderingContext, ratio: number) {
    this.program = spriteProgram(gl, vertex, fragment);
    for (const name of ['samples', 'layers', 'count', 'columns', 'size', 'subtract'])
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    // The largest animated pair is 104 x 96. Leave room for fractional
    // placement at either edge. Larger histories use the ordinary replay.
    const w = this.width = 104 * ratio + 2, h = this.height = 96 * ratio + 2;
    const limit = Math.min(2048, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number);
    this.columns = Math.floor(limit / (2 * w));
    this.capacity = Math.min(LIMIT, this.columns * Math.floor(limit / h));
    this.texture = gl.createTexture()!;
    this.framebuffer = gl.createFramebuffer()!;
  }

  private allocated = false;
  draw(layers: Promotion[], rect: PaintRect, width: number, height: number, ratio: number,
    render: (index: number, above: boolean) => void): void {
    const { gl, width: w, height: h, columns, uniforms: u, data } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    if (!this.allocated) {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, columns * 2 * w, Math.ceil(this.capacity / columns) * h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
      this.allocated = true;
    }
    gl.scissor(0, 0, columns * 2 * w, Math.ceil(layers.length / columns) * h);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    let count = 0, left = width, right = 0, bottom = height, top = 0;
    for (const layer of layers) {
      const x = Math.floor((layer.x - 38) * ratio), y = Math.floor((layer.y - 54) * ratio);
      if (x + w <= rect.x || x >= rect.x + rect.width || y + h <= rect.y || y >= rect.y + rect.height) continue;
      const py = height - y - h;
      left = Math.min(left, x); right = Math.max(right, x + w);
      bottom = Math.min(bottom, py); top = Math.max(top, py + h);
      data[3 * count] = x; data[3 * count + 1] = py; data[3 * count + 2] = layer.weight;
      const dx = count % columns * 2 * w, dy = Math.floor(count / columns) * h;
      gl.viewport(dx - x, dy - py, width, height); gl.scissor(dx, dy, w, h);
      render(layer.index, true);
      gl.viewport(dx + w - x, dy - py, width, height); gl.scissor(dx + w, dy, w, h);
      render(layer.index, false);
      count++;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, width, height);
    if (!count) return;
    left = Math.max(left, rect.x); right = Math.min(right, rect.x + rect.width);
    bottom = Math.max(bottom, height - rect.y - rect.height); top = Math.min(top, height - rect.y);
    gl.scissor(left, bottom, right - left, top - bottom);
    gl.bindVertexArray(null); gl.useProgram(this.program);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform3fv(u.layers, data, 0, count * 3);
    gl.uniform1i(u.count, count); gl.uniform1i(u.columns, columns); gl.uniform2i(u.size, w, h);
    // The negative term is bounded by the original composite. Subtract it
    // first to avoid clamping a positive intermediate on an 8-bit target.
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT); gl.uniform1i(u.subtract, 1); gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.blendEquation(gl.FUNC_ADD); gl.uniform1i(u.subtract, 0); gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  dispose(): void {
    this.gl.deleteProgram(this.program); this.gl.deleteTexture(this.texture); this.gl.deleteFramebuffer(this.framebuffer);
  }
}
