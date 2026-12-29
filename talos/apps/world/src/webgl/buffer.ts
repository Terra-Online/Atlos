import { RangeAllocator } from '@endfield/noclip-viewer/host';
import { rowTexels } from './storage-shader.ts';

type GL = WebGL2RenderingContext;
const rowBytes = rowTexels * 16;

// One texture unit services all read-only storage bindings. WebGL2 has at
// least 16 units per stage. Lighting and transparent materials need 15 of them.
export class Tables {
    readonly gl: GL;
    readonly ranges: RangeAllocator;
    readonly #live = new Set<Buffer>();
    readonly pending = new Set<Buffer>();
    #texture?: WebGLTexture;
    #rows = 0;

    constructor(gl: GL) {
        this.gl = gl;
        this.ranges = new RangeAllocator(Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)));
    }

    allocate(buffer: Buffer) {
        const range = this.ranges.allocate(Math.ceil(buffer.size / rowBytes));
        if (!range) throw new Error('WebGL2 scene storage capacity exhausted');
        this.#live.add(buffer);
        return range;
    }

    release(buffer: Buffer) {
        this.pending.delete(buffer);
        if (buffer.range && this.#live.delete(buffer)) this.ranges.free(buffer.range);
    }

    upload(buffer: Buffer) {
        const gl = this.gl;
        const first = !buffer.range;
        const range = buffer.range ??= this.allocate(buffer);
        if (this.#rows < this.ranges.highWater) {
            this.#rows = Math.min(this.ranges.capacity, Math.max(512, this.#rows * 2, this.ranges.highWater));
            gl.deleteTexture(this.#texture ?? null);
            this.#texture = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0);
            gl.bindSampler(0, null);
            gl.bindTexture(gl.TEXTURE_2D, this.#texture);
            gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, rowTexels, this.#rows);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            for (const other of this.#live) {
                if (other.range) this.#update(other, other.range.start, 0, other.written);
                other.changes.length = 0;
            }
            this.pending.clear();
        } else if (first || this.pending.size) {
            // Drain all queued edits together before the first table draw.
            // Updating the shared texture between shadow and color draws
            // otherwise forces the driver to stop using it and resume later.
            gl.activeTexture(gl.TEXTURE0);
            if (first) this.#update(buffer, range.start, 0, buffer.written);
            for (const other of this.pending) {
                const spans = other.changes;
                const row = other.range!.start;
                for (let i = 0; i < spans.length; i += 2) this.#update(other, row, spans[i], spans[i + 1]);
                spans.length = 0;
            }
            this.pending.clear();
        }
        return range.start * rowTexels;
    }

    #update(buffer: Buffer, row: number, start: number, end: number) {
        const gl = this.gl;
        const words = buffer.words;
        const from = Math.floor(start / 16);
        const to = Math.ceil(end / 16);
        const x = from % rowTexels;
        const y = row + Math.floor(from / rowTexels);
        if (to > from && x + to - from <= rowTexels) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, to - from, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, words, from * 4);
        } else if (to > from) {
            const full = Math.floor(to / rowTexels);
            const rows = row + full - y;
            const left = rows === 1 ? x : 0;
            gl.texSubImage2D(gl.TEXTURE_2D, 0, left, y, rowTexels - left, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, words, (from - x + left) * 4);
            if (to % rowTexels) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row + full, to % rowTexels, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, words, full * rowTexels * 4);
        }
    }
}

export type Readback = (target: Buffer) => Promise<void>;
export type Bytes = ArrayBuffer | ArrayBufferView;

export function bytes(data: Bytes, offset = 0, size?: number) {
    if (!ArrayBuffer.isView(data)) return new Uint8Array(data, offset, size);
    const stride = 'BYTES_PER_ELEMENT' in data ? Number(data.BYTES_PER_ELEMENT) : 1;
    return new Uint8Array(data.buffer, data.byteOffset + offset * stride, size === undefined ? data.byteLength - offset * stride : size * stride);
}

export class Buffer {
    readonly label: string;
    readonly usage: number;
    readonly size: number;
    readonly gpu?: WebGLBuffer;
    readonly #gl: GL;
    readonly #tables: Tables;
    readonly #target: number;
    #data?: ArrayBuffer;
    #mapped?: ArrayBuffer;
    #dead = false;
    #words?: Uint32Array<ArrayBuffer>;
    range?: { start: number; count: number };
    readonly changes: number[] = [];
    written = 0;
    pending?: Readback;

    constructor(tables: Tables, d: GPUBufferDescriptor) {
        const gl = this.#gl = tables.gl;
        this.#tables = tables;
        this.size = d.size;
        this.usage = d.usage;
        this.label = d.label ?? '';
        this.#target = d.usage & GPUBufferUsage.INDEX ? gl.ELEMENT_ARRAY_BUFFER : gl.COPY_WRITE_BUFFER;
        if (d.usage & (GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.UNIFORM)) {
            this.gpu = gl.createBuffer();
            gl.bindBuffer(this.#target, this.gpu);
            // std140 rounds a trailing vec2 (e.g. exposure EV limits) up to
            // a full vec4 even when WGSL's logical block ends after 24 bytes.
            const uniform = d.usage & GPUBufferUsage.UNIFORM;
            gl.bufferData(this.#target, uniform ? Math.ceil(d.size / 16) * 16 : d.size,
                uniform ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
        }
        if (d.mappedAtCreation) this.#mapped = new ArrayBuffer(d.size);
    }

    get data() {
        return this.#data ??= new ArrayBuffer(Math.ceil(this.size / 16) * 16);
    }

    get words() {
        return this.#words ??= new Uint32Array(this.data);
    }

    get mapState() {
        return this.#mapped ? 'mapped' : this.pending ? 'pending' : 'unmapped';
    }

    async mapAsync() {
        await this.pending?.(this);
        this.pending = undefined;
        if (this.#dead) throw new Error('Readback buffer was released');
        this.#mapped = this.data;
    }

    getMappedRange(offset = 0, size = this.size - offset) {
        if (!this.#mapped) throw new Error('Buffer is not mapped');
        if (offset === 0 && size === this.#mapped.byteLength) return this.#mapped;
        return this.#mapped.slice(offset, offset + size);
    }

    unmap() {
        const mapped = this.#mapped;
        this.#mapped = undefined;
        if (!mapped || this.usage & GPUBufferUsage.MAP_READ) return;
        if (!this.gpu && !(this.size % 16)) this.#data = mapped;
        this.write(0, new Uint8Array(mapped));
    }

    write(offset: number, source: Uint8Array) {
        if (!source.length) return;
        if (this.gpu) {
            const gl = this.#gl;
            gl.bindBuffer(this.#target, this.gpu);
            gl.bufferSubData(this.#target, offset, source);
            if (!(this.usage & GPUBufferUsage.UNIFORM)) return;
        }
        if (this.data !== source.buffer || offset !== source.byteOffset)
            new Uint8Array(this.data).set(source, offset);
        this.dirty(offset, source.byteLength);
    }

    dirty(offset: number, length: number) {
        const end = offset + length;
        this.written = Math.max(this.written, end);
        if (!this.range || !length) return;
        // Separate moving rows can be megabytes apart in the instance pool.
        // Keep sorted byte intervals, paying for small gaps to limit GL calls.
        const gap = 4096;
        const spans = this.changes;
        if (!spans.length) this.#tables.pending.add(this);
        let first = spans.length;
        while (first && spans[first - 1] + gap >= offset) first -= 2;
        if (first === spans.length) {
            spans.push(offset, end);
            return;
        }
        let last = first;
        while (last < spans.length && spans[last] <= end + gap) last += 2;
        if (last === first) {
            spans.splice(first, 0, offset, end);
            return;
        }
        spans[first] = Math.min(offset, spans[first]);
        spans[first + 1] = Math.max(end, spans[last - 1]);
        if (last > first + 2) spans.splice(first + 2, last - first - 2);
    }

    copyTo(other: Buffer, from: number, to: number, length: number) {
        if (this.pending) {
            if (from || to) throw new Error('Partial readback copy');
            other.pending = this.pending;
            this.pending = undefined;
        } else if (this.gpu && other.gpu) {
            const gl = this.#gl;
            gl.bindBuffer(gl.COPY_READ_BUFFER, this.gpu);
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, other.gpu);
            gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, from, to, length);
        } else {
            other.write(to, new Uint8Array(this.data, from, length));
        }
    }

    destroy() {
        if (this.#dead) return;
        this.#dead = true;
        this.#tables.release(this);
        this.#gl.deleteBuffer(this.gpu ?? null);
        this.#data = this.#mapped = this.#words = undefined;
    }
}
