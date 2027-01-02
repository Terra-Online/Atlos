import { WebGLContextUnavailable, type OpenFallback } from '@endfield/noclip-viewer/host';
import { programs } from '@endfield/noclip-viewer/shader-programs';
import { dryLighting, waterLighting } from './lighting.ts';
import { foldIrradiance } from './irradiance.ts';
import { init } from 'naga-wasm';
import compiler from 'naga-wasm/naga_bg.wasm?url';
import { Buffer, bytes, Tables, type Bytes } from './buffer.ts';
import { ComputePass, Kernel } from './compute.ts';
import { Group, Programs } from './program.ts';
import { Timeline } from './readback.ts';
import { Pass, Pipeline, Query, Raster, type PassDescriptor } from './render.ts';
import { Shader } from './shader.ts';
import { Images, sampler, extent, type Copy, type Texture } from './texture.ts';

type GL = WebGL2RenderingContext;
// Not yet in all versions of lib.dom.
interface ProvokingVertex {
    readonly FIRST_VERTEX_CONVENTION_WEBGL: GLenum;
    provokingVertexWEBGL(mode: GLenum): void;
}

function contextMessage(event: Event): string {
    const detail = (event as WebGLContextEvent).statusMessage;
    return typeof detail === 'string' ? detail.trim().slice(0, 180) : '';
}
type Transfer = GPUTexelCopyBufferLayout & { buffer: Buffer };

// World writes each draw's inputs before encoding it. WebGL records those
// commands directly into its own queue. Only the end of a frame presents.
class Encoder {
    readonly #device: Device;
    constructor(device: Device) {
        this.#device = device;
    }

    beginRenderPass(descriptor: PassDescriptor) {
        const depth = descriptor.depthStencilAttachment;
        depth?.view.image.attachDepth(!!depth.depthReadOnly);
        return new Pass(this.#device.raster, descriptor);
    }

    beginComputePass() {
        return new ComputePass();
    }

    clearBuffer(buffer: Buffer, offset = 0, size = buffer.size - offset) {
        buffer.words.fill(0, offset / 4, (offset + size) / 4);
        buffer.dirty(offset, size);
    }

    copyBufferToBuffer(a: Buffer, src: number, b: Buffer, dst: number, length: number) {
        a.copyTo(b, src, dst, length);
    }

    copyTextureToTexture(src: Copy, dst: Copy, size: GPUExtent3D) {
        this.#device.images.copy(src, dst, size);
    }

    copyBufferToTexture(src: Transfer, dst: Copy, size: GPUExtent3D) {
        this.#device.images.write(dst, src.buffer.data, src, size);
    }

    copyTextureToBuffer(src: Copy, dst: Transfer, size: GPUExtent3D) {
        const [w, h] = extent(size);
        const view = src.texture.createView({ baseMipLevel: src.mipLevel, mipLevelCount: 1 });
        this.#device.timeline.read(this.#device.images, view, dst.buffer, w, h, undefined, (dst.bytesPerRow ?? w * 4) / 4);
    }

    resolveQuerySet(query: Query, _first: number, _count: number, target: Buffer) {
        const { timeline, gl } = this.#device;
        target.pending = async destination => {
            await timeline.completed();
            if (timeline.stopped) return;
            // A late visibility response must never hide water.
            const visible = !gl.getQueryParameter(query.handle, gl.QUERY_RESULT_AVAILABLE) ||
                Boolean(gl.getQueryParameter(query.handle, gl.QUERY_RESULT));
            destination.words[0] = visible ? 1 : 0;
        };
    }

    finish() {
        return this;
    }
}

class Device {
    readonly canvas: HTMLCanvasElement;
    readonly gl: GL;
    readonly images: Images;
    readonly programs: Programs;
    readonly raster: Raster;
    readonly timeline: Timeline;
    readonly features = new Set<string>();
    readonly limits;
    readonly #anisotropy;
    readonly #end = Promise.withResolvers<Pick<GPUDeviceLostInfo, 'reason' | 'message'>>();
    readonly lost = this.#end.promise;
    readonly #onLoss: (event: Event) => void;
    #output?: Texture;
    #present = false;

    constructor(canvas: HTMLCanvasElement, gl: GL, stopped: (reason: string) => void) {
        this.canvas = canvas;
        this.gl = gl;
        // The local-light atlas is 4096 square. Smaller 3D textures can
        // hold all three irradiance levels by placing them side by side.
        const maxTextureDimension2D = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
        const maxTextureDimension3D = Number(gl.getParameter(gl.MAX_3D_TEXTURE_SIZE));
        if (maxTextureDimension2D < 4096 || maxTextureDimension3D < 256)
            throw new DOMException(`Insufficient WebGL2 texture limits (2D ${maxTextureDimension2D}, 3D ${maxTextureDimension3D}).`, 'NotSupportedError');
        if (gl.getExtension('WEBGL_compressed_texture_s3tc') &&
            gl.getExtension('WEBGL_compressed_texture_s3tc_srgb') &&
            gl.getExtension('EXT_texture_compression_rgtc') && gl.getExtension('EXT_texture_compression_bptc'))
            this.features.add('texture-compression-bc');
        this.features.add('depth32float-stencil8');
        this.features.add('rg11b10ufloat-renderable');
        // WGSL defaults to the first vertex for flat varyings. Matching
        // that convention also avoids index rewriting on ANGLE Metal.
        const flat = gl.getExtension('WEBGL_provoking_vertex') as ProvokingVertex | null;
        flat?.provokingVertexWEBGL(flat.FIRST_VERTEX_CONVENTION_WEBGL);
        if (gl.getExtension('OES_texture_float_linear')) this.features.add('float32-filterable');
        this.#anisotropy = gl.getExtension('EXT_texture_filter_anisotropic');
        this.images = new Images(gl, maxTextureDimension3D < 390);
        this.programs = new Programs(this.images, new Tables(gl));
        this.timeline = new Timeline(this.programs);
        this.raster = new Raster(this.programs);
        this.limits = {
            maxBufferSize: 256 * 1024 * 1024,
            maxStorageBufferBindingSize: 128 * 1024 * 1024,
            maxTextureDimension2D,
            maxTextureDimension3D,
            maxTextureArrayLayers: Number(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS)),
            minUniformBufferOffsetAlignment: Number(gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT)),
            maxColorAttachments: Math.min(Number(gl.getParameter(gl.MAX_DRAW_BUFFERS)), Number(gl.getParameter(gl.MAX_COLOR_ATTACHMENTS))),
            // Choose the viewer's compact material layout and native RGB10_A2
            // targets. WebGL2 has no WebGPU attachment-byte accounting.
            maxSampledTexturesPerShaderStage: Number(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)),
            maxStorageBuffersPerShaderStage: 8,
            maxColorAttachmentBytesPerSample: 40,
        };
        this.#onLoss = event => {
            const detail = contextMessage(event);
            stopped(detail ? 'WebGL2 context lost. ' + detail : 'WebGL2 context lost.');
        };
        canvas.addEventListener('webglcontextlost', this.#onLoss);
    }

    readonly queue = {
        // Transfers consume the supplied view immediately. A mapped staging
        // buffer would add a second copy in JS before the same GL call.
        directUploads: true,
        writeBuffer: (buffer: Buffer, offset: number, data: Bytes, start?: number, size?: number) =>
            buffer.write(offset, bytes(data, start, size)),
        writeTexture: (dst: Copy, data: Bytes, layout: GPUTexelCopyBufferLayout, size: GPUExtent3D) =>
            this.images.write(dst, data, layout, size),
        onSubmittedWorkDone: () => this.timeline.completed(),
        pollSubmittedWork: (work: Promise<void>) => this.timeline.poll(work),
        submit: () => {
            if (!this.#present || !this.#output) return;
            const gl = this.gl;
            const { width, height } = this.#output;
            const source = this.images.single(this.#output.createView());
            gl.disable(gl.SCISSOR_TEST);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
            this.timeline.present();
            gl.blitFramebuffer(0, 0, width, height, 0, height, width, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
            this.#present = false;
        },
    };

    getCurrentTexture() {
        const { width, height } = this.canvas;
        if (this.#output?.width !== width || this.#output.height !== height) {
            this.#output?.destroy();
            this.#output = this.images.create({
                label: 'presentation', size: [width, height], format: 'rgba8unorm',
                usage: GPUTextureUsage.RENDER_ATTACHMENT,
            });
        }
        this.#present = true;
        return this.#output;
    }

    unconfigure(): undefined {
        this.#output?.destroy();
        this.#output = undefined;
    }

    createBuffer(d: GPUBufferDescriptor) { return new Buffer(this.programs.tables, d); }
    createTexture(d: GPUTextureDescriptor) { return this.images.create(d); }
    createSampler(d: GPUSamplerDescriptor = {}) { return sampler(this.gl, d, this.#anisotropy); }
    createShaderModule(d: GPUShaderModuleDescriptor) {
        let code = d.code;
        let rain: string | undefined;
        if (this.limits.maxSampledTexturesPerShaderStage < 20) {
            if (d.label === 'deferred lighting') {
                rain = programs.lighting();
                code = dryLighting(rain);
            } else if (d.label === 'water') code = waterLighting(programs.water(), code);
            else if (d.label === 'mesh-effect-stack') code = programs.effectStack();
        }
        if (this.images.foldVolumes) {
            code = foldIrradiance(code);
            if (rain) rain = foldIrradiance(rain);
        }
        return new Shader({ code }, rain);
    }
    createBindGroupLayout(d: GPUBindGroupLayoutDescriptor) { return d; }
    createPipelineLayout(d: GPUPipelineLayoutDescriptor) { return d; }
    createBindGroup(d: GPUBindGroupDescriptor) { return new Group(d); }
    createCommandEncoder() { return new Encoder(this); }
    createQuerySet() { return new Query(this.gl); }

    createRenderPipeline(d: GPURenderPipelineDescriptor) {
        return new Pipeline(this.raster, d);
    }

    async createRenderPipelineAsync(d: GPURenderPipelineDescriptor) {
        const pipeline = this.createRenderPipeline(d);
        await pipeline.program.ready();
        return pipeline;
    }

    createComputePipeline(d: GPUComputePipelineDescriptor) {
        return new Kernel(this.programs, this.timeline, d);
    }

    async createComputePipelineAsync(d: GPUComputePipelineDescriptor) {
        const pipeline = this.createComputePipeline(d);
        await pipeline.ready();
        return pipeline;
    }

    destroy() {
        if (this.timeline.stopped) return;
        this.canvas.removeEventListener('webglcontextlost', this.#onLoss);
        this.timeline.stop();
        this.programs.stopped = true;
        this.#end.resolve({ reason: 'destroyed', message: 'World viewer closed' });
        this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
}

export const open: OpenFallback = async (canvas, signal, stopped) => {
    signal.throwIfAborted();
    let detail = '';
    const noteCreationError = (event: Event) => { detail = contextMessage(event); };
    canvas.addEventListener('webglcontextcreationerror', noteCreationError);
    let gl: GL | null;
    try {
        gl = canvas.getContext('webgl2', {
            alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false,
        });
    } finally {
        canvas.removeEventListener('webglcontextcreationerror', noteCreationError);
    }
    if (!gl) throw new WebGLContextUnavailable('Unable to create a WebGL2 context.' + (detail ? ' ' + detail : ''));
    let backend: Device;
    try {
        if (!gl.getExtension('EXT_color_buffer_float'))
            throw new DOMException('Floating-point render targets are unavailable (EXT_color_buffer_float).', 'NotSupportedError');
        await init({ module_or_path: compiler });
        signal.throwIfAborted();
        if (gl.isContextLost()) throw new Error('WebGL2 context lost during startup.');
        backend = new Device(canvas, gl, stopped);
    } catch (error) {
        const lost = gl.isContextLost();
        if (!lost) gl.getExtension('WEBGL_lose_context')?.loseContext();
        signal.throwIfAborted();
        if (lost) throw new Error('WebGL2 context lost during startup.', { cause: error });
        throw error;
    }
    // TypeGPU accepts only the branded browser types. This private command
    // subset is confined to World. Never install a navigator.gpu replacement.
    return {
        device: backend as unknown as GPUDevice,
        surface: { getCurrentTexture: () => backend.getCurrentTexture() as unknown as GPUTexture,
            unconfigure: () => backend.unconfigure() },
        adapterName: 'WebGL2',
        features: {
            textureCompressionBc: backend.features.has('texture-compression-bc'),
            depth32floatStencil8: true, timestampQuery: false,
            float32Filterable: backend.features.has('float32-filterable'),
            indirectFirstInstance: false, depthClipControl: false, rg11b10ufloatRenderable: true,
        },
    };
};
