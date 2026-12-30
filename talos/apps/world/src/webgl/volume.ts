import type { Bindings, Program } from './program.ts';
import type { Images, Texture, View, Size } from './texture.ts';

// Updating a single X column in a clipmap crosses 128 Z slices. Rendering
// and copying each layer separately stalls tile-based GPUs. Rasterize a
// stack of slices per draw, reusing the pixel buffers directly as 3D uploads.
const rows = 2048;

interface Plane {
    data: WebGLBuffer;
    capacity: number;
    bytes: number;
    type: number;
}

interface Strip {
    x: number;
    y: number;
    z: number;
    width: number;
    height: number;
    depth: number;
    planes: Plane[];
}

class Source {
    readonly #strips: Strip[];
    readonly #height: number;
    readonly #first: number;

    constructor(strips: Strip[], height: number, first: number) {
        this.#strips = strips;
        this.#height = height;
        this.#first = first;
    }

    copy(target: Texture, [x, y, z]: Size, [u, v, w]: Size, [width, height, depth]: Size) {
        const gl = target.images.gl;
        const texture = target.allocate();
        target.images.edit(target.target, texture);
        const folded = target.images.foldVolumes;
        const border = folded && this.#first === 0 ? 1 : 0;
        if (folded) {
            const level = Math.floor(w / 130);
            v += level * (target.height + 2 * border) + border;
            w -= level * 130;
        }
        for (let j = 0; j < height; j += this.#height) {
            const row = (y + j) % this.#height;
            const n = Math.min(this.#height, height - j);
            const strip = this.#strips.find(s =>
                x >= s.x && x + width <= s.x + s.width && row >= s.y && row + n <= s.y + s.height &&
                z >= s.z && z + depth <= s.z + s.depth);
            if (!strip) throw new Error('Irradiance copy outside its update');
            const plane = strip.planes[this.#first + Math.floor((y + j) / this.#height)];
            const offset = ((z - strip.z) * strip.height + row - strip.y) * strip.width + x - strip.x;
            gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, plane.data);
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, strip.width);
            gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, strip.height);
            gl.texSubImage3D(target.target, 0, u, v + j, w, width, n, depth, gl.RGBA, plane.type, offset * plane.bytes);
            // Mirror the touched Y edges, including the existing Z border uploads.
            if (border && row === 0)
                gl.texSubImage3D(target.target, 0, u, v + this.#height, w, width, 1, depth, gl.RGBA, plane.type, offset * plane.bytes);
            if (border && row + n === this.#height)
                gl.texSubImage3D(target.target, 0, u, v - row - 1, w, width, 1, depth, gl.RGBA, plane.type,
                    (offset + (n - 1) * strip.width) * plane.bytes);
        }
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    }
}

export class Volume {
    readonly #images: Images;
    readonly #targets: View[] = [];
    readonly #strips: Strip[] = [];
    readonly #pool: Plane[][] = [];
    #pass?: Bindings;
    #slice?: WebGLUniformLocation | null;
    #height?: WebGLUniformLocation | null;
    #half = false;

    constructor(images: Images) {
        this.#images = images;
    }

    update(program: Program, pass: Bindings, a: Texture, b: Texture, w: number, h: number, d: number) {
        const params = pass.groups[0].buffer(0).words;
        const x = params[12], y = params[13], z = params[14];
        const width = Math.min(w, a.width - x), height = Math.min(h, a.height - y);
        const depth = Math.min(d, a.depthOrArrayLayers - z);
        if (width <= 0 || height <= 0 || depth <= 0) return;
        const gl = this.#images.gl;
        if (!this.#targets.length) {
            for (const { format } of [a, b, b, b]) {
                this.#targets.push(this.#images.create({
                    size: [a.width, rows], format, usage: GPUTextureUsage.RENDER_ATTACHMENT,
                }).createView());
            }
            this.#slice = gl.getUniformLocation(program.handle, 'worldSlice');
            this.#height = gl.getUniformLocation(program.handle, 'worldHeight');
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.#images.frame(this.#targets));
            this.#half = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === gl.RGBA &&
                gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === gl.HALF_FLOAT;
        }
        if (this.#pass !== pass) {
            this.#pass = pass;
            this.#strips.length = 0;
            a.source = new Source(this.#strips, a.height, 0);
            b.source = new Source(this.#strips, a.height, 1);
        }
        const planes = this.#pool[this.#strips.length] ??= this.#targets.map((_, i) => ({
            data: gl.createBuffer(), capacity: 0,
            bytes: i ? 4 : this.#half ? 8 : 16,
            type: i ? gl.UNSIGNED_BYTE : this.#half ? gl.HALF_FLOAT : gl.FLOAT,
        }));
        this.#strips.push({ x, y, z, width, height, depth, planes });
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.#images.frame(this.#targets));
        gl.uniform1i(this.#height!, height);
        const chunk = Math.floor(rows / height);
        for (let i = 0; i < depth; i += chunk) {
            const count = Math.min(depth - i, chunk);
            gl.viewport(0, 0, width, height * count);
            gl.uniform1ui(this.#slice!, i);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            for (let j = 0; j < planes.length; j++) {
                const plane = planes[j];
                gl.bindBuffer(gl.PIXEL_PACK_BUFFER, plane.data);
                const size = width * height * depth * plane.bytes;
                if (size > plane.capacity) gl.bufferData(gl.PIXEL_PACK_BUFFER, plane.capacity = size, gl.STREAM_COPY);
                gl.readBuffer(gl.COLOR_ATTACHMENT0 + j);
                gl.readPixels(0, 0, width, height * count, gl.RGBA, plane.type, i * width * height * plane.bytes);
            }
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        }
    }
}
