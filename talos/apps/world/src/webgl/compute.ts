import { Bindings, emptyFragment, fullScreen, Program, type Programs, stage } from './program.ts';
import { fragmentKernel, type Output, skinVertex } from './kernel-shader.ts';
import { reduceHistogram, reduceMips, type Timeline } from './readback.ts';
import type { Texture } from './texture.ts';
import { Volume } from './volume.ts';
import { Cloth } from './cloth.ts';

export class ComputePass extends Bindings {
    #pipeline!: Kernel;

    setPipeline(pipeline: Kernel) {
        this.#pipeline = pipeline;
    }

    dispatchWorkgroups(x: number, y = 1, z = 1) {
        this.#pipeline.run(this, x, y, z);
    }

    end() {
        this.groups.length = 0;
    }
}

class Skin {
    readonly #streams: WebGLBuffer[];
    readonly #program: Program;
    #capacity = 0;

    constructor(program: Program) {
        this.#program = program;
        this.#streams = Array.from({ length: 3 }, () => program.owner.gl.createBuffer());
    }

    run(input: Bindings) {
        const gl = this.#program.owner.gl;
        const group = input.groups[0];
        const params = group.buffer(0).words;
        const vertices = group.buffer(3).gpu!;
        const n = params[0];
        this.#program.bind(input);
        const resize = n > this.#capacity;
        if (resize) this.#capacity = Math.max(n, this.#capacity * 2);
        gl.bindBuffer(gl.COPY_READ_BUFFER, null);
        for (let i = 0; i < 3; i++) {
            const stream = this.#streams[i];
            gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, i, stream);
            if (resize) gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, this.#capacity * (i ? 4 : 8), gl.DYNAMIC_COPY);
        }
        gl.enable(gl.RASTERIZER_DISCARD);
        gl.beginTransformFeedback(gl.POINTS);
        gl.drawArrays(gl.POINTS, 0, n);
        gl.endTransformFeedback();
        gl.disable(gl.RASTERIZER_DISCARD);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, vertices);
        for (let i = 0; i < 3; i++) {
            gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, i, null);
            const offset = i ? params[4 + i] : 0;
            if (offset === 0xffffffff) continue;
            gl.bindBuffer(gl.COPY_READ_BUFFER, this.#streams[i]);
            gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, offset * 4, n * (i ? 4 : 8));
        }
    }
}

export class Kernel {
    readonly #owner: Programs;
    readonly #timeline: Timeline;
    readonly #program?: Program;
    readonly #entry: string;
    readonly #outputs: Output[] = [];
    readonly #skin?: Skin;
    readonly #cloth?: Cloth;
    readonly #span: number;
    #scratch?: Texture;
    #volume?: Volume;
    #extent?: WebGLUniformLocation | null;
    #slice?: WebGLUniformLocation | null;

    constructor(owner: Programs, timeline: Timeline, descriptor: GPUComputePipelineDescriptor) {
        this.#owner = owner;
        this.#timeline = timeline;
        const s = stage(descriptor.compute, 'compute');
        this.#entry = s.entry;
        const { gl } = owner;
        if (s.entry === 'csFroxelIntegrate') {
            const targets = Math.min(Number(gl.getParameter(gl.MAX_DRAW_BUFFERS)), Number(gl.getParameter(gl.MAX_COLOR_ATTACHMENTS)));
            this.#span = targets >= 8 ? 8 : 4;
        } else this.#span = s.entry === 'csFroxelInject' ? 4 : 1;
        if (s.entry === 'csClothSim') {
            this.#cloth = new Cloth();
        } else if (s.entry === 'csSkin') {
            this.#program = new Program(owner, skinVertex(s), emptyFragment, [s], ['skinPosition', 'skinNormal', 'skinTangent']);
            this.#skin = new Skin(this.#program);
        } else {
            const fragment = fragmentKernel(s, this.#span);
            this.#outputs = fragment.outputs;
            this.#program = new Program(owner, fullScreen, fragment.code, [s]);
        }
    }

    async ready() {
        await this.#program?.ready();
    }

    getBindGroupLayout(index: number) {
        return { index };
    }

    run(input: Bindings, x: number, y: number, z: number) {
        if (this.#cloth) return this.#cloth.step(input.groups[0], x);
        if (this.#skin) return this.#skin.run(input);
        const { gl, images } = this.#owner;
        gl.bindVertexArray(null);
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.CULL_FACE);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.BLEND);
        gl.colorMask(true, true, true, true);
        const program = this.#program!;
        program.bind(input);
        if (this.#extent === undefined) {
            this.#extent = gl.getUniformLocation(program.handle, 'worldExtent');
            this.#slice = gl.getUniformLocation(program.handle, 'worldSlice');
        }
        if (!this.#outputs.length) {
            this.#reduce(input);
            return;
        }
        const colors = this.#outputs.map(({ group, binding }) => input.groups[group].image(binding));
        const { image, level } = colors[0];
        const width = Math.max(1, image.width >> level);
        const height = Math.max(1, image.height >> level);
        const layers = image.depthOrArrayLayers;
        gl.uniform3i(this.#extent, width, height, layers);
        if (this.#entry === 'csIrradianceUpdate') {
            this.#volume ??= new Volume(images);
            // origin.w stores workgroup padding so the raster pass only reads back the copied box.
            const pad = input.groups[0].buffer(0).words[15];
            this.#volume.update(program, input, image, colors[1].image,
                x * 4 - (pad & 3), y * 4 - ((pad >> 2) & 3), z * 4 - ((pad >> 4) & 3));
            return;
        }
        gl.viewport(0, 0, width, height);
        if (layers === 1) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, images.frame(colors));
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            return;
        }
        for (let i = 0; i < layers; i += this.#span) {
            const views = Array.from({ length: this.#span }, (_, j) => image.createView({ baseArrayLayer: i + j }));
            gl.bindFramebuffer(gl.FRAMEBUFFER, images.frame(views));
            gl.uniform1ui(this.#slice!, i);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
    }

    #reduce(input: Bindings) {
        const { gl, images } = this.#owner;
        const group = input.groups[0];
        const hist = this.#entry === 'csHistogram';
        const params = group.buffer(hist ? 1 : 2).words;
        const { image } = group.image(0);
        const stride = params[hist ? 2 : 3];
        const looks = params[2];
        const width = Math.ceil(image.width / stride), height = Math.ceil(image.height / stride);
        if (!hist && stride === 1) {
            // A full sweep already has one packed R32UI word per pixel.
            this.#timeline.read(images, group.image(0), group.buffer(1), width, height,
                (values, out) => reduceMips(values, out, looks));
            return;
        }
        if (!this.#scratch || this.#scratch.width < width || this.#scratch.height < height) {
            this.#scratch?.destroy();
            this.#scratch = images.create({
                size: [width, height], format: 'r32uint', usage: GPUTextureUsage.RENDER_ATTACHMENT,
            });
        }
        const view = this.#scratch.createView();
        gl.bindFramebuffer(gl.FRAMEBUFFER, images.single(view));
        gl.viewport(0, 0, width, height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        this.#timeline.read(images, view, group.buffer(hist ? 2 : 1), width, height,
            hist ? reduceHistogram : (values, out) => reduceMips(values, out, looks));
    }
}
