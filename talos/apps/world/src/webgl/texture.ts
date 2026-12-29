import { bytes, type Bytes } from './buffer.ts';

type GL = WebGL2RenderingContext;
export type Size = [number, number, number];
export type Copy = { texture: Texture; mipLevel?: number; origin?: GPUOrigin3D };
export type View = { image: Texture; level: number; layer: number; count: number };

export function extent(size: GPUExtent3D): Size {
    if ('width' in size) return [size.width, size.height ?? 1, size.depthOrArrayLayers ?? 1];
    const [w, h = 1, layers = 1] = size;
    return [w, h, layers];
}

function origin(value?: GPUOrigin3D): Size {
    if (!value) return [0, 0, 0];
    if (Symbol.iterator in value) {
        const [x = 0, y = 0, z = 0] = value;
        return [x, y, z];
    }
    return [value.x ?? 0, value.y ?? 0, value.z ?? 0];
}

export const compare = {
    never: 0x0200, less: 0x0201, equal: 0x0202, 'less-equal': 0x0203,
    greater: 0x0204, 'not-equal': 0x0205, 'greater-equal': 0x0206, always: 0x0207,
};

export function sampler(gl: GL, d: GPUSamplerDescriptor, anisotropy: EXT_texture_filter_anisotropic | null) {
    const s = gl.createSampler();
    const wrap = (v?: GPUAddressMode) => v === 'repeat' ? gl.REPEAT :
        v === 'mirror-repeat' ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE;
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap(d.addressModeU));
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap(d.addressModeV));
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_R, wrap(d.addressModeW));
    gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, d.magFilter === 'linear' ? gl.LINEAR : gl.NEAREST);
    const linear = d.minFilter === 'linear';
    gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, d.mipmapFilter === 'linear'
        ? linear ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_LINEAR
        : linear ? gl.LINEAR_MIPMAP_NEAREST : gl.NEAREST_MIPMAP_NEAREST);
    gl.samplerParameterf(s, gl.TEXTURE_MIN_LOD, d.lodMinClamp ?? 0);
    gl.samplerParameterf(s, gl.TEXTURE_MAX_LOD, d.lodMaxClamp ?? 32);
    if (d.compare) {
        gl.samplerParameteri(s, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
        gl.samplerParameteri(s, gl.TEXTURE_COMPARE_FUNC, compare[d.compare]);
    }
    if (anisotropy && d.maxAnisotropy && d.maxAnisotropy > 1)
        gl.samplerParameterf(s, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, d.maxAnisotropy);
    return s;
}

type Format = [internal: number, components: number, type: number, bytes: number];

function formats(g: GL): Partial<Record<GPUTextureFormat, Format>> {
    return {
        r8unorm: [g.R8, g.RED, g.UNSIGNED_BYTE, 1],
        rg8unorm: [g.RG8, g.RG, g.UNSIGNED_BYTE, 2],
        rgba8unorm: [g.RGBA8, g.RGBA, g.UNSIGNED_BYTE, 4],
        'rgba8unorm-srgb': [g.SRGB8_ALPHA8, g.RGBA, g.UNSIGNED_BYTE, 4],
        rgb10a2unorm: [g.RGB10_A2, g.RGBA, g.UNSIGNED_INT_2_10_10_10_REV, 4],
        rgb9e5ufloat: [g.RGB9_E5, g.RGB, g.UNSIGNED_INT_5_9_9_9_REV, 4],
        rg11b10ufloat: [g.R11F_G11F_B10F, g.RGB, g.UNSIGNED_INT_10F_11F_11F_REV, 4],
        r16float: [g.R16F, g.RED, g.HALF_FLOAT, 2],
        rg16float: [g.RG16F, g.RG, g.HALF_FLOAT, 4],
        rgba16float: [g.RGBA16F, g.RGBA, g.HALF_FLOAT, 8],
        r32uint: [g.R32UI, g.RED_INTEGER, g.UNSIGNED_INT, 4],
        rgba32uint: [g.RGBA32UI, g.RGBA_INTEGER, g.UNSIGNED_INT, 16],
        r32float: [g.R32F, g.RED, g.FLOAT, 4],
        depth16unorm: [g.DEPTH_COMPONENT16, g.DEPTH_COMPONENT, g.UNSIGNED_SHORT, 2],
        depth32float: [g.DEPTH_COMPONENT32F, g.DEPTH_COMPONENT, g.FLOAT, 4],
        'depth32float-stencil8': [g.DEPTH32F_STENCIL8, g.DEPTH_STENCIL, g.FLOAT_32_UNSIGNED_INT_24_8_REV, 8],
        'bc1-rgba-unorm': [0x83f1, 0, 0, 8],
        'bc1-rgba-unorm-srgb': [0x8c4d, 0, 0, 8],
        'bc2-rgba-unorm': [0x83f2, 0, 0, 16],
        'bc2-rgba-unorm-srgb': [0x8c4e, 0, 0, 16],
        'bc3-rgba-unorm': [0x83f3, 0, 0, 16],
        'bc3-rgba-unorm-srgb': [0x8c4f, 0, 0, 16],
        'bc4-r-unorm': [0x8dbb, 0, 0, 8],
        'bc5-rg-unorm': [0x8dbd, 0, 0, 16],
        'bc6h-rgb-ufloat': [0x8e8f, 0, 0, 16],
        'bc7-rgba-unorm': [0x8e8c, 0, 0, 16],
        'bc7-rgba-unorm-srgb': [0x8e8d, 0, 0, 16],
    };
}

let nextId = 1;

export class Texture {
    readonly id = nextId++;
    readonly images: Images;
    readonly width: number;
    readonly height: number;
    readonly depthOrArrayLayers: number;
    readonly dimension: GPUTextureDimension;
    readonly mipLevelCount: number;
    readonly label: string;
    readonly usage: number;
    readonly format: GPUTextureFormat;
    readonly info: Format;
    readonly depth: boolean;
    readonly stencil: boolean;
    readonly layer: number;
    readonly frames = new Set<Frame>();
    source?: { copy(target: Texture, origin: Size, destination: Size, size: Size): void };
    readonly levels = new Map<number, Uint8Array>();
    #texture?: WebGLTexture;
    #other?: Texture;
    #view?: View;
    #snapshot?: Texture;
    readable?: View;
    target = 0;
    base = 0;
    last = 0;

    constructor(images: Images, d: GPUTextureDescriptor, pair?: Texture) {
        this.images = images;
        [this.width, this.height, this.depthOrArrayLayers] = extent(d.size);
        this.label = d.label ?? '';
        this.mipLevelCount = d.mipLevelCount ?? 1;
        this.dimension = d.dimension ?? '2d';
        this.usage = d.usage;
        this.format = d.format;
        const info = images.formats[d.format];
        if (!info) throw new Error('Unsupported WebGL2 format ' + d.format);
        this.info = info;
        this.depth = d.format.startsWith('depth');
        this.stencil = d.format === 'depth32float-stencil8';
        this.layer = pair ? 1 : 0;
        this.#other = pair;
        this.last = this.mipLevelCount - 1;
    }

    allocate(view?: GPUTextureViewDimension): WebGLTexture {
        if (this.#texture) return this.#texture;
        if (this.#other) {
            const texture = this.#other.allocate();
            this.target = this.#other.target;
            return this.#texture = texture;
        }
        const { gl } = this.images;
        const pair = this.label === 'gbuffer A';
        const folded = this.images.foldVolumes && this.label.startsWith('irradiance stacked ');
        const array = folded && this.label === 'irradiance stacked b';
        // Empty packages keep their 1×1×1 placeholders and use the same sampler types.
        const stack = folded && this.depthOrArrayLayers === 390;
        const layers = pair ? 2 : stack ? 130 : this.depthOrArrayLayers;
        const height = stack ? (this.height + (array ? 0 : 2)) * 3 : this.height;
        this.target = array ? gl.TEXTURE_2D_ARRAY : this.dimension === '3d' ? gl.TEXTURE_3D
            : view === 'cube' || (layers === 6 && view !== '2d-array' && view !== 'cube-array') ? gl.TEXTURE_CUBE_MAP
            : layers > 1 || view === '2d-array' ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D;
        this.#texture = gl.createTexture();
        this.images.edit(this.target, this.#texture);
        if (this.target === gl.TEXTURE_3D || this.target === gl.TEXTURE_2D_ARRAY) {
            gl.texStorage3D(this.target, this.mipLevelCount, this.info[0], this.width, height, layers);
        } else gl.texStorage2D(this.target, this.mipLevelCount, this.info[0], this.width, this.height);
        gl.texParameteri(this.target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(this.target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(this.target, gl.TEXTURE_MAX_LEVEL, this.last);
        return this.#texture;
    }

    createView(d: GPUTextureViewDescriptor = {}): View {
        if (!(this.dimension === '3d' && this.usage === (GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC)))
            this.allocate(d.dimension);
        const level = d.baseMipLevel ?? 0;
        const layer = d.baseArrayLayer ?? this.layer;
        const count = d.mipLevelCount ?? this.mipLevelCount - level;
        if (level === 0 && layer === this.layer && count === this.mipLevelCount)
            return this.#view ??= { image: this, level, layer, count };
        return { image: this, level, layer, count };
    }

    // A read-only depth attachment is sampleable in WebGPU. WebGL forbids
    // the feedback loop even with depth writes masked. Reuse one snapshot
    // across consecutive decals, refraction and transparent passes.
    attachDepth(readOnly: boolean) {
        if (!readOnly) {
            this.readable = undefined;
        } else if (!this.readable) {
            const size = [this.width, this.height];
            this.#snapshot ??= this.images.create({
                size, format: this.format, usage: GPUTextureUsage.TEXTURE_BINDING,
            });
            this.images.copy({ texture: this }, { texture: this.#snapshot }, size);
            this.readable = this.#snapshot.createView();
        }
    }

    destroy() {
        this.#snapshot?.destroy();
        for (const frame of this.frames) frame.remove();
        if (!this.#other && this.#texture) this.images.gl.deleteTexture(this.#texture);
        this.levels.clear();
        this.#texture = undefined;
    }
}

class Frame {
    readonly handle: WebGLFramebuffer;
    readonly #images: Images;
    readonly #key: string;
    readonly #textures: Texture[] = [];

    constructor(images: Images, key: string, colors: readonly View[], depth?: View) {
        const gl = images.gl;
        this.#images = images;
        this.#key = key;
        this.handle = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.handle);
        const attach = ({ image, layer, level }: View, attachment: number) => {
            const tex = image.allocate();
            if (image.target === gl.TEXTURE_2D_ARRAY || image.target === gl.TEXTURE_3D)
                gl.framebufferTextureLayer(gl.FRAMEBUFFER, attachment, tex, level, layer);
            else gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment,
                image.target === gl.TEXTURE_CUBE_MAP ? gl.TEXTURE_CUBE_MAP_POSITIVE_X + layer : gl.TEXTURE_2D, tex, level);
            this.#textures.push(image);
            image.frames.add(this);
        };
        colors.forEach((color, i) => attach(color, gl.COLOR_ATTACHMENT0 + i));
        if (depth) attach(depth, depth.image.stencil ? gl.DEPTH_STENCIL_ATTACHMENT : gl.DEPTH_ATTACHMENT);
        if (colors.length !== 1) gl.drawBuffers(colors.length ? colors.map((_, i) => gl.COLOR_ATTACHMENT0 + i) : [gl.NONE]);
        if (!colors.length) gl.readBuffer(gl.NONE);
        images.checkAttachments(this.#textures);
    }

    remove() {
        this.#images.gl.deleteFramebuffer(this.handle);
        this.#images.frames.delete(this.#key);
        for (const image of this.#textures) image.frames.delete(this);
    }
}

function viewKey({ image, layer, level }: View) {
    return image.id + '.' + level + '.' + layer;
}

export class Images {
    readonly foldVolumes: boolean;
    readonly gl: GL;
    readonly formats: ReturnType<typeof formats>;
    readonly frames = new Map<string, Frame>();
    readonly #verified = new Set<string>();
    readonly #bound: (View | undefined)[] = [];
    readonly #samplers: (WebGLSampler | null)[] = [];
    readonly #scratch: number;
    #pair?: Texture;

    constructor(gl: GL, foldVolumes = false) {
        this.foldVolumes = foldVolumes;
        this.gl = gl;
        this.formats = formats(gl);
        this.#scratch = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) - 1;
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    }

    // Mixed floating-point, normalized and integer outputs are legal on
    // their own. Check each new combination once, outside the draw loop.
    checkAttachments(textures: Texture[]) {
        const layout = textures.map(t => t.format).join(', ');
        if (this.#verified.has(layout)) return;
        const gl = this.gl;
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE) {
            const { width, height } = textures[0];
            throw new Error(`WebGL2 framebuffer 0x${status.toString(16)} (${width}×${height}, ${layout})`);
        }
        this.#verified.add(layout);
    }

    create(d: GPUTextureDescriptor) {
        const image = new Texture(this, d, d.label === 'gbuffer B' ? this.#pair : undefined);
        if (d.label === 'gbuffer A') this.#pair = image;
        if (d.label === 'gbuffer B') this.#pair = undefined;
        return image;
    }

    edit(target: number, texture: WebGLTexture) {
        this.gl.activeTexture(this.gl.TEXTURE0 + this.#scratch);
        this.gl.bindTexture(target, texture);
        this.#bound[this.#scratch] = undefined;
    }

    bind(unit: number, view: View, sampler: WebGLSampler | null) {
        const gl = this.gl;
        view = view.image.readable ?? view;
        if (this.#samplers[unit] !== sampler) {
            gl.bindSampler(unit, sampler);
            this.#samplers[unit] = sampler;
        }
        const { image, level, count } = view;
        if (this.#bound[unit] === view && image.base === level && image.last === level + count - 1) return;
        const handle = image.allocate();
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(image.target, handle);
        this.#bound[unit] = view;
        if (image.base !== level || image.last !== level + count - 1) {
            gl.texParameteri(image.target, gl.TEXTURE_BASE_LEVEL, image.base = level);
            gl.texParameteri(image.target, gl.TEXTURE_MAX_LEVEL, image.last = level + count - 1);
        }
    }

    frame(colors: readonly View[], depth?: View) {
        let key = depth ? 'd' + viewKey(depth) : '';
        for (const color of colors) key += '/' + viewKey(color);
        let frame = this.frames.get(key);
        if (!frame) {
            frame = new Frame(this, key, colors, depth);
            this.frames.set(key, frame);
        }
        return frame.handle;
    }

    single(view: View) {
        return view.image.depth ? this.frame([], view) : this.frame([view]);
    }

    write(dst: Copy, data: Bytes, layout: GPUTexelCopyBufferLayout, size: GPUExtent3D) {
        const gl = this.gl;
        const { texture: image, mipLevel: level = 0 } = dst;
        const texture = image.allocate();
        const [x, y, z] = origin(dst.origin);
        const [w, h, layers] = extent(size);
        const width = Math.min(w, Math.max(1, image.width >> level));
        const height = Math.min(h, Math.max(1, image.height >> level));
        const [internal, format, type, bpp] = image.info;
        const row = (format ? width : Math.ceil(width / 4)) * bpp;
        const rows = format ? height : Math.ceil(height / 4);
        const step = layout.bytesPerRow ?? row;
        const stride = (layout.rowsPerImage ?? rows) * step;
        const source = bytes(data, layout.offset ?? 0);
        let raw = source.subarray(0, row * rows * layers);
        if (row !== step || stride !== row * rows) {
            raw = new Uint8Array(row * rows * layers);
            for (let i = 0; i < layers; i++) for (let j = 0; j < rows; j++) {
                const from = i * stride + j * step;
                raw.set(source.subarray(from, from + row), (i * rows + j) * row);
            }
        } else if (format && type !== gl.UNSIGNED_BYTE && raw.byteOffset % (type === gl.HALF_FLOAT ? 2 : 4)) {
            // The decoded view may start at an unaligned blob offset.
            raw = raw.slice();
        }
        this.edit(image.target, texture);
        // Compressed and RGB9_E5 levels cannot be attached to a framebuffer.
        // Keep just their packed bytes through the viewer's mip promotions.
        // The cloth simulation samples the two channels of the 512×512
        // single-level wind map on the CPU. Keep that upload rather than
        // stopping the GPU for a readback at the first visible cloth.
        const wind = image.format === 'rgba8unorm' && image.mipLevelCount === 1 &&
            image.width === 512 && image.height === 512 && image.depthOrArrayLayers === 1;
        if ((!format || image.format === 'rgb9e5ufloat' || wind) && image.usage & GPUTextureUsage.COPY_SRC)
            image.levels.set(level, raw.slice());
        const volume = image.target === gl.TEXTURE_3D || image.target === gl.TEXTURE_2D_ARRAY;
        const faces = image.target === gl.TEXTURE_CUBE_MAP;
        for (let i = 0; i < (faces ? layers : 1); i++) {
            const target = faces ? gl.TEXTURE_CUBE_MAP_POSITIVE_X + z + i : image.target;
            const part = faces ? raw.subarray(i * row * rows, (i + 1) * row * rows) : raw;
            if (!format) {
                if (volume) gl.compressedTexSubImage3D(target, level, x, y, z, width, height, layers, internal, part);
                else gl.compressedTexSubImage2D(target, level, x, y, width, height, internal, part);
            } else {
                const pixels = type === gl.UNSIGNED_BYTE ? part :
                    type === gl.HALF_FLOAT ? new Uint16Array(part.buffer, part.byteOffset, part.byteLength / 2) :
                    type === gl.FLOAT ? new Float32Array(part.buffer, part.byteOffset, part.byteLength / 4) :
                    new Uint32Array(part.buffer, part.byteOffset, part.byteLength / 4);
                if (volume) gl.texSubImage3D(target, level, x, y, z, width, height, layers, format, type, pixels);
                else gl.texSubImage2D(target, level, x, y, width, height, format, type, pixels);
            }
        }
    }

    copy(src: Copy, dst: Copy, size: GPUExtent3D) {
        const { texture: a, mipLevel: from = 0 } = src;
        const { texture: b, mipLevel: to = 0 } = dst;
        const [x, y, z] = origin(src.origin);
        const [u, v, w] = origin(dst.origin);
        const [width, height, layers] = extent(size);
        if (a.source) return a.source.copy(b, [x, y, z], [u, v, w], [width, height, layers]);
        const data = a.levels.get(from);
        if (data) {
            this.write(dst, data, {}, size);
            return;
        }
        const gl = this.gl;
        gl.disable(gl.SCISSOR_TEST);
        for (let i = 0; i < layers; i++) {
            const source = this.single(a.createView({ baseMipLevel: from, baseArrayLayer: z + i + a.layer }));
            const target = this.single(b.createView({ baseMipLevel: to, baseArrayLayer: w + i + b.layer }));
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
            gl.blitFramebuffer(x, y, x + width, y + height, u, v, u + width, v + height,
                a.depth ? gl.DEPTH_BUFFER_BIT | (a.stencil ? gl.STENCIL_BUFFER_BIT : 0) : gl.COLOR_BUFFER_BIT, gl.NEAREST);
        }
    }
}
