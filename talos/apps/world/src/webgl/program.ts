import { checkProgram } from '@/services/map/core/canvas/canvasWebGL';
import type { ResourceBinding } from 'naga-wasm';
import { Shader, type Stage } from './shader.ts';
import type { Buffer, Tables } from './buffer.ts';
import type { Images, View } from './texture.ts';

type GL = WebGL2RenderingContext;

// The viewer can omit an optional effect only on a live context's link failure.
class WebGLProgramLinkError extends Error {
    override name = 'WebGLProgramLinkError';
}

interface Slice {
    buffer: Buffer;
    offset?: number;
    size?: number;
}

export class Group {
    readonly entries: (Slice | View | WebGLSampler)[] = [];

    constructor({ entries }: GPUBindGroupDescriptor) {
        for (const { binding, resource } of entries) this.entries[binding] = resource;
    }

    buffer(index: number) {
        return (this.entries[index] as Slice).buffer;
    }

    image(index: number) {
        return this.entries[index] as View;
    }
}

export class Bindings {
    readonly groups: Group[] = [];
    // Frame and weather uniforms both use dynamic offsets at binding zero.
    readonly offsets: number[] = [];

    setBindGroup(index: number, group: Group, offsets?: readonly number[]) {
        this.groups[index] = group;
        this.offsets[index] = offsets?.[0] ?? 0;
    }
}

interface Uniform extends ResourceBinding {
    index: number;
}
interface Slot extends ResourceBinding {
    uniform: WebGLUniformLocation;
    value: number;
}
interface Image extends ResourceBinding {
    unit: number;
    sampler?: ResourceBinding;
}

export function stage(descriptor: GPUProgrammableStage, kind: 'vertex' | 'fragment' | 'compute') {
    const module = descriptor.module;
    if (!(module instanceof Shader)) throw new Error('Unexpected WebGL2 shader module');
    return module.stage(kind, descriptor.entryPoint);
}

export class Programs {
    readonly gl: GL;
    readonly images: Images;
    readonly tables: Tables;
    readonly parallel: KHR_parallel_shader_compile | null;
    readonly #stages = new Map<string, WebGLShader>();
    readonly #pairs = new Map<string, Program>();
    readonly #ids = new WeakMap<Stage, number>();
    #nextId = 0;
    current?: Program;
    stopped = false;

    constructor(images: Images, tables: Tables) {
        this.gl = images.gl;
        this.images = images;
        this.tables = tables;
        this.parallel = this.gl.getExtension('KHR_parallel_shader_compile');
    }

    source(type: number, code: string) {
        let shader = this.#stages.get(code);
        if (!shader) {
            const gl = this.gl;
            shader = gl.createShader(type)!;
            gl.shaderSource(shader, code);
            gl.compileShader(shader);
            this.#stages.set(code, shader);
        }
        return shader;
    }

    #id(stage: Stage) {
        let id = this.#ids.get(stage);
        if (id === undefined) this.#ids.set(stage, id = ++this.#nextId);
        return id;
    }

    pair(vertex: Stage, fragment?: Stage): Program {
        const key = this.#id(vertex) + '/' + (fragment ? this.#id(fragment) : 0);
        let pair = this.#pairs.get(key);
        if (!pair) {
            pair = new Program(this, vertex.code, fragment?.code ?? emptyFragment, fragment ? [vertex, fragment] : [vertex]);
            this.#pairs.set(key, pair);
        }
        return pair;
    }
}

export const emptyFragment = '#version 300 es\nprecision highp float;\nvoid main() {}';
export const fullScreen = `#version 300 es
void main() {
    gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0);
}`;

export class Program {
    readonly owner: Programs;
    readonly handle: WebGLProgram;
    readonly #stages: Stage[];
    readonly #blocks: Uniform[] = [];
    readonly #tables: Slot[] = [];
    readonly #images: Image[] = [];
    #linked = false;
    #ready?: Promise<void>;
    #instance: WebGLUniformLocation | null = null;
    #first = 0;
    #initialized = false;
    #lastGroup?: Group;

    constructor(owner: Programs, vertex: string, fragment: string, stages: Stage[], feedback?: string[]) {
        const gl = owner.gl;
        this.owner = owner;
        this.#stages = stages;
        const program = this.handle = gl.createProgram();
        gl.attachShader(program, owner.source(gl.VERTEX_SHADER, vertex));
        gl.attachShader(program, owner.source(gl.FRAGMENT_SHADER, fragment));
        if (feedback) gl.transformFeedbackVaryings(program, feedback, gl.SEPARATE_ATTRIBS);
        gl.linkProgram(program);
    }

    ready() {
        return this.#ready ??= this.#wait();
    }

    async #wait() {
        const { gl, parallel } = this.owner;
        while (parallel && !this.owner.stopped && !gl.isContextLost() &&
                !gl.getProgramParameter(this.handle, parallel.COMPLETION_STATUS_KHR))
            await new Promise(resolve => setTimeout(resolve, 4));
        if (!this.owner.stopped) this.link();
    }

    link() {
        if (this.#linked) return;
        const gl = this.owner.gl;
        const program = this.handle;
        try {
            checkProgram(gl, program);
        } catch (error) {
            if (gl.isContextLost()) throw new Error('WebGL2 context lost during program linking.', { cause: error });
            throw new WebGLProgramLinkError('WebGL2 ' + this.#stages.map(s => s.entry).join('/') + ': ' + String(error));
        }
        this.#linked = true;
        this.#instance = gl.getUniformLocation(program, 'naga_vs_first_instance');
        for (const stage of this.#stages) {
            for (const [name, binding] of Object.entries(stage.uniforms)) {
                if (!binding) continue;
                const block = gl.getUniformBlockIndex(program, name);
                if (block === gl.INVALID_INDEX) continue;
                const index = this.#blocks.length;
                gl.uniformBlockBinding(program, block, index);
                this.#blocks.push({ ...binding, index });
            }
            for (const { name, ...binding } of stage.tables) {
                const uniform = gl.getUniformLocation(program, name);
                if (uniform) this.#tables.push({ ...binding, uniform, value: -1 });
            }
        }
    }

    // Sampler assignments are per program. Do this only at first use, never
    // during parallel compilation while another program might be drawing.
    #initialize() {
        const gl = this.owner.gl;
        this.#initialized = true;
        for (const stage of this.#stages) {
            for (const [name, { texture, sampler }] of Object.entries(stage.textures)) {
                if (!texture) continue;
                const location = gl.getUniformLocation(this.handle, name);
                if (!location) continue;
                const unit = this.#images.length + 1;
                this.#images.push({ ...texture, unit, sampler });
                gl.uniform1i(location, unit);
            }
        }
    }

    bind(input: Bindings, force = true, wetSurface?: View) {
        const { gl, images, tables } = this.owner;
        const groups = input.groups;
        if (this.owner.current !== this) {
            this.link();
            gl.useProgram(this.handle);
            this.owner.current = this;
            if (!this.#initialized) this.#initialize();
            force = true;
        }
        // Mesh draws change only the material group between adjacent draws.
        if (force) {
            for (const { group, binding, index } of this.#blocks) {
                const { buffer, offset = 0, size } = groups[group].entries[binding] as Slice;
                const at = offset + (binding === 0 ? input.offsets[group] : 0);
                gl.bindBufferRange(gl.UNIFORM_BUFFER, index, buffer.gpu!, at, Math.ceil((size ?? buffer.size - at) / 16) * 16);
            }
            for (const slot of this.#tables) {
                const { buffer, offset = 0 } = groups[slot.group].entries[slot.binding] as Slice;
                const at = tables.upload(buffer) + offset / 16;
                if (slot.value !== at) gl.uniform1i(slot.uniform, slot.value = at);
            }
        } else if (groups[3] === this.#lastGroup) return;
        this.#lastGroup = groups[3];
        for (const { unit, group, binding, sampler } of this.#images) {
            if (!force && group !== 3 && sampler?.group !== 3) continue;
            const view = wetSurface && group === 2 && binding === 7 ? wetSurface : groups[group].image(binding);
            images.bind(unit, view,
                sampler ? groups[sampler.group].entries[sampler.binding] as WebGLSampler : null);
        }
    }

    first(value: number) {
        if (this.#instance && this.#first !== value)
            this.owner.gl.uniform1ui(this.#instance, this.#first = value);
    }
}
