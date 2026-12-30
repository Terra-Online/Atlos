import { Bindings, type Group, type Program, type Programs, stage } from './program.ts';
import { compare, type View } from './texture.ts';
import type { Buffer } from './buffer.ts';
import { GBuffer } from './gbuffer.ts';

type GL = WebGL2RenderingContext;
type Attribute = {
    slot: number;
    location: number;
    type: number;
    width: number;
    normalized: boolean;
    stride: number;
    offset: number;
    instanced: boolean;
};

function attributes(gl: GL, vertex: GPUVertexState) {
    const result: Attribute[] = [];
    let slot = 0;
    for (const layout of vertex.buffers ?? []) {
        if (layout) for (const { shaderLocation, offset, format } of layout.attributes) {
            const [kind, width] = format.split('x');
            const type = kind === 'float32' ? gl.FLOAT : kind === 'unorm16' ? gl.UNSIGNED_SHORT
                : kind === 'snorm16' ? gl.SHORT : kind === 'unorm8' ? gl.UNSIGNED_BYTE
                    : kind === 'snorm8' ? gl.BYTE : undefined;
            if (!type) throw new Error('Unsupported WebGL2 vertex format ' + format);
            result.push({ slot, location: shaderLocation, type, width: Number(width), normalized: type !== gl.FLOAT,
                stride: layout.arrayStride, offset, instanced: layout.stepMode === 'instance' });
        }
        slot++;
    }
    return result;
}

function blendFactor(gl: GL, name?: GPUBlendFactor) {
    switch (name) {
        case 'zero': return gl.ZERO;
        case 'one': return gl.ONE;
        case 'src': return gl.SRC_COLOR;
        case 'one-minus-src': return gl.ONE_MINUS_SRC_COLOR;
        case 'dst': return gl.DST_COLOR;
        case 'one-minus-dst': return gl.ONE_MINUS_DST_COLOR;
        case 'src-alpha': return gl.SRC_ALPHA;
        case 'one-minus-src-alpha': return gl.ONE_MINUS_SRC_ALPHA;
        case 'dst-alpha': return gl.DST_ALPHA;
        case 'one-minus-dst-alpha': return gl.ONE_MINUS_DST_ALPHA;
        default: throw new Error('Unsupported blend factor ' + name);
    }
}

function equation(gl: GL, op?: GPUBlendOperation) {
    switch (op) {
        case 'min': return gl.MIN;
        case 'max': return gl.MAX;
        case 'subtract': return gl.FUNC_SUBTRACT;
        case 'reverse-subtract': return gl.FUNC_REVERSE_SUBTRACT;
        default: return gl.FUNC_ADD;
    }
}

type Targets = (GPUColorTargetState | null | undefined)[];

// Lit decals write additive emission, replacement normals/material and
// premultiplied albedo. Without indexed blending, route a draw only to the
// destinations sharing one blend state. All ordinary draws still run once.
function splitTargets(gl: GL, targets: Targets) {
    const groups = new Map<string, { draw: number[]; state: Targets }>();
    const all = targets.map((_, i) => gl.COLOR_ATTACHMENT0 + i);
    targets.forEach((target, i) => {
        const key = JSON.stringify([target?.writeMask, target?.blend]);
        let group = groups.get(key);
        if (!group) {
            group = { draw: all.map(() => gl.NONE), state: [target] };
            groups.set(key, group);
        }
        group.draw[i] = all[i];
    });
    return groups.size > 1 ? { all, groups: Array.from(groups.values()) } : undefined;
}

function blend(gl: GL, ext: OES_draw_buffers_indexed | null, targets: Targets) {
    const separate = targets.length > 1 && targets.some(t => t?.blend || t?.writeMask !== targets[0]?.writeMask) && ext;
    if (!separate) gl.disable(gl.BLEND);
    for (let i = 0; i < (separate ? targets.length : 1); i++) {
        const target = targets[i];
        const mask = target?.writeMask ?? (target ? 15 : 0);
        if (separate) {
            separate.colorMaskiOES(i, !!(mask & 1), !!(mask & 2), !!(mask & 4), !!(mask & 8));
            if (target?.blend) separate.enableiOES(gl.BLEND, i);
            else separate.disableiOES(gl.BLEND, i);
        } else gl.colorMask(!!(mask & 1), !!(mask & 2), !!(mask & 4), !!(mask & 8));
        if (!target?.blend) continue;
        const { color, alpha } = target.blend;
        const rgb = equation(gl, color.operation), a = equation(gl, alpha.operation);
        const src = blendFactor(gl, color.srcFactor ?? 'one'), dst = blendFactor(gl, color.dstFactor ?? 'zero');
        const srcA = blendFactor(gl, alpha.srcFactor ?? 'one'), dstA = blendFactor(gl, alpha.dstFactor ?? 'zero');
        if (separate) {
            separate.blendEquationSeparateiOES(i, rgb, a);
            separate.blendFuncSeparateiOES(i, src, dst, srcA, dstA);
        } else {
            gl.enable(gl.BLEND);
            gl.blendEquationSeparate(rgb, a);
            gl.blendFuncSeparate(src, dst, srcA, dstA);
        }
    }
}

function operation(gl: GL, op?: GPUStencilOperation) {
    switch (op) {
        case 'zero': return gl.ZERO;
        case 'replace': return gl.REPLACE;
        case 'invert': return gl.INVERT;
        case 'increment-clamp': return gl.INCR;
        case 'decrement-clamp': return gl.DECR;
        case 'increment-wrap': return gl.INCR_WRAP;
        case 'decrement-wrap': return gl.DECR_WRAP;
        default: return gl.KEEP;
    }
}

interface Rain {
    surface: Program;
    shade: Program;
}

export class Pipeline {
    readonly program;
    readonly mode;
    readonly descriptor: GPURenderPipelineDescriptor;
    readonly targets;
    readonly attributes: Attribute[];
    readonly arrays = new WeakMap<Buffer, WeakMap<Buffer, WebGLVertexArrayObject>>();
    readonly instanced: boolean;
    readonly split?: ReturnType<typeof splitTargets>;
    readonly rain?: () => Rain;

    constructor(raster: Raster, d: GPURenderPipelineDescriptor) {
        const { gl, programs, packed } = raster;
        this.descriptor = d;
        this.attributes = attributes(gl, d.vertex);
        this.instanced = this.attributes.some(a => a.instanced);
        this.targets = Array.from(d.fragment?.targets ?? []);
        let fragment = d.fragment && stage(d.fragment, 'fragment');
        if (packed && this.targets.length === 6) {
            if (fragment && this.targets[0]?.writeMask !== 0) fragment = packed.fragment(fragment);
            this.targets.length = 4;
        }
        const vertex = stage(d.vertex, 'vertex');
        this.program = programs.pair(vertex, fragment);
        const rain = fragment?.rain;
        if (rain) {
            let pair: Rain | undefined;
            this.rain = () => {
                if (pair) return pair;
                const { surface, shade } = rain();
                return pair = { surface: programs.pair(vertex, surface), shade: programs.pair(vertex, shade) };
            };
        }
        if (!raster.indexed && this.targets.length > 1)
            this.split = splitTargets(gl, this.targets);
        switch (d.primitive?.topology) {
            case 'line-list': this.mode = gl.LINES; break;
            case 'triangle-strip': this.mode = gl.TRIANGLE_STRIP; break;
            case 'line-strip': this.mode = gl.LINE_STRIP; break;
            case 'point-list': this.mode = gl.POINTS; break;
            default: this.mode = gl.TRIANGLES;
        }
    }

    getBindGroupLayout(index: number) {
        // Automatic layouts need no native object. Naga reflects their bindings at link time.
        return { index };
    }
}

export class Raster {
    readonly gl: GL;
    readonly programs: Programs;
    readonly packed?: GBuffer;
    readonly indexed: OES_draw_buffers_indexed | null;
    readonly #vao: WebGLVertexArrayObject;
    #paged = false;
    #indices?: WebGLBuffer;
    readonly #sources: WebGLBuffer[] = [];
    readonly #formats: Attribute[] = [];
    readonly #offsets: number[] = [];
    #mask = 0;
    #divisors = 0;
    #previous?: Pipeline;
    #wet?: { view: View; frame: WebGLFramebuffer };

    constructor(programs: Programs) {
        this.gl = programs.gl;
        this.programs = programs;
        const gl = this.gl;
        if (Math.min(Number(gl.getParameter(gl.MAX_DRAW_BUFFERS)), Number(gl.getParameter(gl.MAX_COLOR_ATTACHMENTS))) < 6)
            this.packed = new GBuffer(programs);
        // Older DOM libraries declare the interface without a getExtension overload.
        this.indexed = gl.getExtension('OES_draw_buffers_indexed') as OES_draw_buffers_indexed | null;
        this.#vao = this.gl.createVertexArray();
    }

    bindRain(rain: Rain, frame: WebGLFramebuffer, input: Bindings) {
        const { gl, programs: { images } } = this;
        const { width, height } = input.groups[2].image(0).image;
        if (this.#wet?.view.image.width !== width || this.#wet.view.image.height !== height) {
            this.#wet?.view.image.destroy();
            const image = images.create({
                size: [width, height, 2], format: 'rgba16float',
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            const view = image.createView();
            this.#wet = { view, frame: images.frame([view, image.createView({ baseArrayLayer: 1 })]) };
        }
        // Both draws are full-screen triangles with the same grid viewport.
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.#wet.frame);
        rain.surface.bind(input);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
        rain.shade.bind(input, true, this.#wet.view);
    }

    begin() {
        const gl = this.gl;
        this.#previous = undefined;
        this.#paged = false;
        gl.bindVertexArray(this.#vao);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        gl.depthMask(true);
        gl.stencilMask(255);
    }

    apply(pipeline: Pipeline) {
        if (this.#previous === pipeline) return;
        const gl = this.gl;
        const { primitive, depthStencil: depth } = pipeline.descriptor;
        const cull = primitive?.cullMode;
        if (cull && cull !== 'none') {
            gl.enable(gl.CULL_FACE);
            gl.cullFace(cull === 'back' ? gl.BACK : gl.FRONT);
        } else gl.disable(gl.CULL_FACE);
        // Naga flips clip-space Y. Store row zero at the bottom of every
        // offscreen target, then turn the final image over once on presentation.
        gl.frontFace(primitive?.frontFace === 'cw' ? gl.CCW : gl.CW);
        if (depth) {
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(compare[depth.depthCompare ?? 'always']);
            gl.depthMask(!!depth.depthWriteEnabled);
        } else gl.disable(gl.DEPTH_TEST);
        if (depth?.depthBias || depth?.depthBiasSlopeScale) {
            gl.enable(gl.POLYGON_OFFSET_FILL);
            gl.polygonOffset(depth.depthBiasSlopeScale ?? 0, depth.depthBias ?? 0);
        } else gl.disable(gl.POLYGON_OFFSET_FILL);
        if (depth?.stencilFront || depth?.stencilBack) {
            gl.enable(gl.STENCIL_TEST);
            gl.stencilMask(depth.stencilWriteMask ?? 255);
            this.stencil(pipeline, 0);
        } else gl.disable(gl.STENCIL_TEST);
        if (!pipeline.split) blend(gl, this.indexed, pipeline.targets);
        this.#previous = pipeline;
    }

    vertices(pipeline: Pipeline, sources: Buffer[], offsets: number[], base: number, first: number, indices?: Buffer) {
        const gl = this.gl;
        const positions = sources[0];
        if (base === 0 && !pipeline.instanced && positions?.page && indices?.page && pipeline.attributes.length) {
            // The position page owns one immutable set of companion streams.
            // A VAO also references its element buffer, so either page can
            // retire it. Standalone geometry keeps the shared mutable VAO.
            let pages = pipeline.arrays.get(positions);
            if (!pages) {
                pages = new WeakMap<Buffer, WebGLVertexArrayObject>();
                pipeline.arrays.set(positions, pages);
            }
            const bound = pages.get(indices);
            this.#paged = true;
            if (bound) {
                gl.bindVertexArray(bound);
                return;
            }
            const vao = gl.createVertexArray();
            pages.set(indices, vao);
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices.gpu!);
            for (const attr of pipeline.attributes) {
                gl.enableVertexAttribArray(attr.location);
                gl.bindBuffer(gl.ARRAY_BUFFER, sources[attr.slot].gpu!);
                gl.vertexAttribPointer(attr.location, attr.width, attr.type, attr.normalized, attr.stride, offsets[attr.slot] + attr.offset);
            }
            const release = () => {
                positions.page!.delete(release);
                indices.page!.delete(release);
                pages.delete(indices);
                gl.deleteVertexArray(vao);
            };
            positions.page.add(release);
            indices.page.add(release);
            return;
        }
        if (this.#paged) {
            gl.bindVertexArray(this.#vao);
            this.#paged = false;
        }
        if (indices && this.#indices !== indices.gpu) {
            this.#indices = indices.gpu;
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices.gpu!);
        }
        let mask = 0, divisors = 0;
        for (const attr of pipeline.attributes) {
            const { location } = attr;
            const bit = 1 << location;
            const source = sources[attr.slot];
            // Missing streams are all-zero vertex records. Constant values
            // avoid offsetting the finite dummy buffer by a pooled base vertex.
            if (source.label === 'zero streams') {
                gl.vertexAttrib4f(location, 0, 0, 0, 0);
                continue;
            }
            if (!(this.#mask & bit)) gl.enableVertexAttribArray(location);
            if (attr.instanced) divisors |= bit;
            mask |= bit;
            // Cache only the pointers in this VAO. Pool growth replaces the
            // handle, and evicted geometry never leaves a per-draw VAO behind.
            const offset = offsets[attr.slot] + attr.offset + (attr.instanced ? first : base) * attr.stride;
            const previous = this.#formats[location];
            if (this.#sources[location] === source.gpu && this.#offsets[location] === offset &&
                previous.type === attr.type && previous.width === attr.width && previous.stride === attr.stride)
                continue;
            gl.bindBuffer(gl.ARRAY_BUFFER, source.gpu!);
            gl.vertexAttribPointer(location, attr.width, attr.type, attr.normalized, attr.stride, offset);
            this.#sources[location] = source.gpu!;
            this.#formats[location] = attr;
            this.#offsets[location] = offset;
        }
        for (let left = this.#mask & ~mask; left; left &= left - 1)
            gl.disableVertexAttribArray(31 - Math.clz32(left & -left));
        for (let change = this.#divisors ^ divisors; change; change &= change - 1) {
            const bit = change & -change;
            gl.vertexAttribDivisor(31 - Math.clz32(bit), divisors & bit ? 1 : 0);
        }
        this.#mask = mask;
        this.#divisors = divisors;
    }

    stencil(pipeline: Pipeline, ref: number) {
        const state = pipeline.descriptor.depthStencil;
        if (!state) return;
        const gl = this.gl;
        const update = (face: number, slot?: GPUStencilFaceState) => {
            gl.stencilFuncSeparate(face, compare[slot?.compare ?? 'always'], ref, state.stencilReadMask ?? 255);
            gl.stencilOpSeparate(face, operation(gl, slot?.failOp), operation(gl, slot?.depthFailOp), operation(gl, slot?.passOp));
        };
        update(gl.FRONT, state.stencilFront);
        update(gl.BACK, state.stencilBack);
    }
}

export class Query {
    readonly handle: WebGLQuery;
    readonly #gl: GL;

    constructor(gl: GL) {
        this.#gl = gl;
        this.handle = gl.createQuery();
    }

    destroy() {
        this.#gl.deleteQuery(this.handle);
    }
}

interface Color {
    view: View;
    loadOp: GPULoadOp;
    clearValue?: GPUColor;
}
export interface PassDescriptor {
    colorAttachments: Color[];
    depthStencilAttachment?: Omit<GPURenderPassDepthStencilAttachment, 'view'> & { view: View };
    occlusionQuerySet?: Query;
    label?: string;
}

const zero = new Float32Array(4);
const zeroUint = new Uint32Array(4);
export class Pass extends Bindings {
    readonly #gl: GL;
    readonly #frame: WebGLFramebuffer;
    readonly #raster: Raster;
    readonly #query?: Query;
    readonly #resolve?: View[];
    readonly #vertices: Buffer[] = [];
    readonly #offsets: number[] = [];
    #indexType = 0;
    #indices?: Buffer;
    #indexOffset = 0;
    #pipeline!: Pipeline;
    #dirty = true;
    #lastBase = NaN;
    #lastFirst = NaN;

    constructor(raster: Raster, descriptor: PassDescriptor) {
        super();
        const gl = this.#gl = raster.gl;
        this.#raster = raster;
        this.#query = descriptor.occlusionQuerySet;
        const { colorAttachments: colors, depthStencilAttachment: depth } = descriptor;
        const view = colors[0]?.view ?? depth!.view;
        let attachments = colors.map(c => c.view);
        if (raster.packed && attachments.length === 6) {
            this.#resolve = attachments;
            attachments = raster.packed.attachments(attachments);
        }
        this.#frame = raster.programs.images.frame(attachments, depth?.view);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.#frame);
        raster.begin();
        gl.viewport(0, 0, Math.max(1, view.image.width >> view.level), Math.max(1, view.image.height >> view.level));
        for (let i = 0; i < attachments.length; i++) {
            const { loadOp, clearValue: v } = colors[i];
            if (loadOp !== 'clear') continue;
            const value = !v ? zero : 'r' in v ? [v.r, v.g, v.b, v.a] : Array.from(v);
            const format = attachments[i].image.format;
            if (format === 'r32uint' || format === 'rgba32uint') gl.clearBufferuiv(gl.COLOR, i, zeroUint);
            else gl.clearBufferfv(gl.COLOR, i, value);
        }
        if (depth?.depthLoadOp === 'clear') gl.clearBufferfv(gl.DEPTH, 0, [depth.depthClearValue ?? 0]);
        if (depth?.stencilLoadOp === 'clear') gl.clearBufferiv(gl.STENCIL, 0, [depth.stencilClearValue ?? 0]);
    }

    setViewport(x: number, y: number, width: number, height: number) {
        this.#gl.viewport(x, y, width, height);
    }

    setScissorRect(x: number, y: number, width: number, height: number) {
        this.#gl.enable(this.#gl.SCISSOR_TEST);
        this.#gl.scissor(x, y, width, height);
    }

    setPipeline(pipeline: Pipeline) {
        if (pipeline === this.#pipeline) return;
        this.#raster.apply(pipeline);
        this.#pipeline = pipeline;
        this.#dirty = true;
        this.#lastBase = NaN;
    }

    override setBindGroup(index: number, group: Group, offsets?: readonly number[]) {
        if (index !== 3 && (this.groups[index] !== group || offsets)) this.#dirty = true;
        super.setBindGroup(index, group, offsets);
    }

    setVertexBuffer(slot: number, buffer: Buffer, offset = 0) {
        if (buffer === this.#vertices[slot] && offset === this.#offsets[slot]) return;
        this.#vertices[slot] = buffer;
        this.#offsets[slot] = offset;
        this.#lastBase = NaN;
    }

    setIndexBuffer(buffer: Buffer, format: GPUIndexFormat, offset = 0) {
        const gl = this.#gl;
        if (this.#indices !== buffer) this.#lastBase = NaN;
        this.#indices = buffer;
        this.#indexType = format === 'uint16' ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
        this.#indexOffset = offset;
    }

    setStencilReference(value: number) {
        this.#raster.stencil(this.#pipeline, value);
    }

    #bind(base: number, first: number) {
        const pipeline = this.#pipeline;
        if (pipeline.rain && this.groups[3].buffer(0).words.some(Boolean)) {
            this.#raster.bindRain(pipeline.rain(), this.#frame, this);
            return;
        }
        pipeline.program.bind(this, this.#dirty);
        this.#dirty = false;
        pipeline.program.first(first);
        if (this.#lastBase === base && (!pipeline.instanced || this.#lastFirst === first)) return;
        this.#lastBase = base;
        this.#lastFirst = first;
        this.#raster.vertices(pipeline, this.#vertices, this.#offsets, base, first, this.#indices);
    }

    #split(draw: () => void) {
        const gl = this.#gl;
        const { groups, all } = this.#pipeline.split!;
        const depth = this.#pipeline.descriptor.depthStencil;
        for (let i = 0; i < groups.length; i++) {
            const final = i === groups.length - 1;
            if (depth?.depthWriteEnabled) gl.depthMask(final);
            if (depth?.stencilFront || depth?.stencilBack)
                gl.stencilMask(final ? depth.stencilWriteMask ?? 255 : 0);
            gl.drawBuffers(groups[i].draw);
            blend(gl, null, groups[i].state);
            draw();
        }
        gl.drawBuffers(all);
    }

    draw(count: number, instances = 1, start = 0, first = 0) {
        this.#bind(0, first);
        if (this.#pipeline.split)
            return this.#split(() => this.#gl.drawArraysInstanced(this.#pipeline.mode, start, count, instances));
        this.#gl.drawArraysInstanced(this.#pipeline.mode, start, count, instances);
    }

    drawIndexed(count: number, instances = 1, start = 0, base = 0, first = 0) {
        const offset = this.#indexOffset + start * (this.#indexType === this.#gl.UNSIGNED_SHORT ? 2 : 4);
        this.#bind(base, first);
        if (this.#pipeline.split)
            return this.#split(() => this.#gl.drawElementsInstanced(this.#pipeline.mode, count, this.#indexType, offset, instances));
        this.#gl.drawElementsInstanced(this.#pipeline.mode, count, this.#indexType, offset, instances);
    }

    beginOcclusionQuery() {
        this.#gl.beginQuery(this.#gl.ANY_SAMPLES_PASSED, this.#query!.handle);
    }

    endOcclusionQuery() {
        this.#gl.endQuery(this.#gl.ANY_SAMPLES_PASSED);
    }

    // TypeGPU identifies native render passes by draw and executeBundles.
    // World submits explicit draws and never records render bundles.
    executeBundles() {
        throw new Error('Render bundles are unsupported in World WebGL2');
    }

    end() {
        this.#gl.bindVertexArray(null);
        if (this.#resolve) this.#raster.packed!.resolve(this.#resolve);
    }
}
