import { fullScreen, Program, type Programs } from './program.ts';
import type { View } from './texture.ts';
import { packedWidth, type Rect } from './feedback-data.ts';

type RecordType = 'mips' | 'exposure';
type Complete = (results?: Uint32Array[]) => void;
interface Read {
    view: View;
    rect: Rect;
    result?: Promise<Uint32Array | undefined>;
}

// Pack integer feedback into the opaque drawing buffer immediately before
// the final blit replaces it. Neither alpha nor scene colours carry data.
const encode = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D records;
uniform ivec3 bounds;
out vec4 packedBytes;
uint word(int x, int y) {
    int at = min(x, textureSize(records, 0).x - 1);
    return texelFetch(records, ivec2(at, y), 0).r;
}
void main() {
    int x = int(gl_FragCoord.x), y = bounds.y - 1 - int(gl_FragCoord.y);
    if (x == 0 || x == bounds.x) {
        uint tag = uint((bounds.z + y) * 13 + 17) & 255u;
        uvec3 header = uvec3(tag, tag ^ 255u, 165u);
        packedBytes = vec4(vec3(x == 0 ? header : header ^ uvec3(255u)), 255.0) / 255.0;
        return;
    }
    int start = (x - 1) * 3;
    int i = start >> 2;
    uint shift = uint((start & 3) * 8);
    uint bits = word(i, y) >> shift;
    if (shift > 8u) bits |= word(i + 1, y) << (32u - shift);
    packedBytes = vec4(vec3((uvec3(bits) >> uvec3(0u, 8u, 16u)) & uvec3(255u)), 255.0) / 255.0;
}`;

export class Feedback {
    readonly #owner: Programs;
    readonly #workers: Worker[] = [];
    #limit = 3;
    readonly #program: WebGLProgram;
    readonly #bounds: WebGLUniformLocation | null;
    readonly #pending = new Map<number, Complete>();
    readonly #checks = { mips: 0, exposure: 0 };
    #queue: Read[] = [];
    #next = 0;
    #slow = 0;
    #late = 0;
    #inFlight = 0;
    #closed = false;

    constructor(owner: Programs) {
        this.#owner = owner;
        const { gl } = owner;
        const program = new Program(owner, fullScreen, encode, []);
        program.link();
        this.#program = program.handle;
        this.#bounds = gl.getUniformLocation(program.handle, 'bounds');
        gl.useProgram(program.handle);
        owner.current = undefined;
        gl.uniform1i(gl.getUniformLocation(program.handle, 'records'), 1);
        this.#addWorker();
    }

    #addWorker() {
        const worker = new Worker(new URL('./feedback-worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }: MessageEvent<{ id: number; results?: Uint32Array[] }>) => {
            if (this.#closed) return;
            this.#inFlight--;
            if (!data.results) return this.stop();
            const resolve = this.#pending.get(data.id);
            if (!resolve) return;
            this.#late = 0;
            resolve(data.results);
            this.#pending.delete(data.id);
        };
        worker.onerror = event => {
            event.preventDefault();
            this.stop();
        };
        worker.onmessageerror = () => this.stop();
        this.#workers.push(worker);
        return worker;
    }

    #worker(id: number) {
        // Some implementations serialize GPU waits inside VideoFrame.copyTo.
        // Add a reader only after a verified round trip and overlapping work.
        const count = this.#workers.length;
        if (count < this.#limit && this.#inFlight >= count && (this.#checks.mips || this.#checks.exposure)) {
            try { return this.#addWorker(); }
            catch { this.#limit = count; }
        }
        return this.#workers[id % count];
    }

    verified(format: RecordType) {
        return !this.#closed && this.#checks[format] >= 5;
    }

    verify(format: RecordType, words: Uint32Array, native: Uint32Array) {
        if (words.length !== native.length || words.some((value, i) => value !== native[i])) return this.stop();
        this.#checks[format]++;
    }

    plan(view: View, w: number, h: number): Read | undefined {
        // Up to three mip buffers and two exposure buffers can be mapping
        // concurrently. A smaller limit sends their bursts back through the
        // synchronous driver path even when the worker is keeping up.
        if (this.#closed || this.#inFlight >= 5) return;
        const job: Read = { view, rect: [w, h] };
        this.#queue.push(job);
        return job;
    }

    // One GPU snapshot per frame. Every source has a distinct texture and is
    // stable up to the present blit. No presentation means a normal PBO read.
    submit() {
        if (!this.#queue.length || this.#closed) return;
        const { gl, images } = this.#owner;
        const reads = this.#queue;
        this.#queue = [];
        const w = packedWidth(Math.max(...reads.map(job => job.rect[0])));
        const h = reads.reduce((sum, job) => sum + job.rect[1], 0);
        if (w > gl.drawingBufferWidth || h > gl.drawingBufferHeight) return;
        const start = performance.now();
        let frame: VideoFrame | undefined;
        try {
            gl.disable(gl.BLEND);
            gl.disable(gl.CULL_FACE);
            gl.disable(gl.DEPTH_TEST);
            gl.disable(gl.STENCIL_TEST);
            gl.colorMask(true, true, true, true);
            gl.disable(gl.DITHER);
            gl.useProgram(this.#program);
            this.#owner.current = undefined;
            let top = gl.drawingBufferHeight;
            for (const { view, rect: [width, height] } of reads) {
                const pixels = packedWidth(width);
                gl.viewport(0, top - height, pixels, height);
                gl.uniform3i(this.#bounds, pixels - 1, top, gl.drawingBufferHeight - top);
                images.bind(1, view, null);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
                top -= height;
            }
            const id = ++this.#next;
            frame = new VideoFrame(gl.canvas, {
                timestamp: id, alpha: 'discard', visibleRect: { x: 0, y: 0, width: w, height: h },
            });
            if (id > 2) this.#slow = performance.now() - start > 5 ? this.#slow + 1 : 0;
            if (this.#slow >= 3) return this.stop();
            const { promise, resolve } = Promise.withResolvers<Uint32Array[] | undefined>();
            const worker = this.#worker(id);
            this.#pending.set(id, resolve);
            this.#inFlight++;
            worker.postMessage({ id, frame, rects: reads.map(job => job.rect) }, [frame]);
            frame = undefined;
            // Pipeline warm-up can delay delivery of an otherwise valid
            // snapshot. Use the pack buffer for that frame and keep trying.
            const timer = setTimeout(() => {
                if (!this.#pending.delete(id)) return;
                resolve(undefined);
                // A timeout unblocks the PBO but the worker still owns its
                // VideoFrame. Other workers can mask a stalled reader.
                if (++this.#late >= 6 || this.#inFlight - this.#pending.size >= 3) this.stop();
            }, 200);
            void promise.then(() => clearTimeout(timer));
            reads.forEach((read, i) => { read.result = promise.then(results => results?.[i]); });
        } catch {
            this.stop();
        } finally {
            frame?.close();
            gl.enable(gl.DITHER);
        }
    }

    clear() { this.#queue.length = 0; }

    stop() {
        if (this.#closed) return;
        this.#closed = true;
        for (const worker of this.#workers) worker.terminate();
        this.#workers.length = 0;
        this.clear();
        for (const resolve of this.#pending.values()) resolve();
        this.#pending.clear();
    }
}
