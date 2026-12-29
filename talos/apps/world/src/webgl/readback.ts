import type { Buffer } from './buffer.ts';
import type { Images, View } from './texture.ts';

type GL = WebGL2RenderingContext;
type Fold = (words: Uint32Array, target: Uint32Array) => void;

// The renderer submits reads, calls mapAsync, then tracks the frame queue
// in the same turn. One fence covers all of them, including streaming ticks.
export class Timeline {
    readonly #gl: GL;
    #pending?: Promise<void>;
    readonly #idle: WebGLBuffer[] = [];
    readonly #singleChannel = new Map<GPUTextureFormat, boolean>();
    #rgba = new Uint32Array(0);
    #records = new Uint32Array(0);
    stopped = false;

    constructor(gl: GL) {
        this.#gl = gl;
    }

    completed() {
        return this.#pending ??= Promise.resolve().then(() => {
            this.#pending = undefined;
            const gl = this.#gl;
            if (this.stopped) return;
            const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            if (!fence) throw new Error('WebGL2 fence creation failed');
            gl.flush();
            return new Promise<void>((resolve, reject) => {
                const check = () => {
                    const result = this.stopped ? gl.WAIT_FAILED : gl.clientWaitSync(fence, 0, 0);
                    if (result === gl.TIMEOUT_EXPIRED) {
                        setTimeout(check, 2);
                        return;
                    }
                    gl.deleteSync(fence);
                    if (result === gl.WAIT_FAILED) reject(new Error('WebGL2 queue stopped'));
                    else resolve();
                };
                setTimeout(check, 0);
            });
        });
    }

    read(images: Images, view: View, target: Buffer, width: number, height: number, fold?: Fold, pitch = width) {
        const gl = this.#gl;
        const pbo = this.#idle.pop() ?? gl.createBuffer();
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, images.single(view));
        // Some drivers accept RED for uploads but allow only RGBA on read.
        // Query once per attachment format, with the actual read FBO bound.
        const { format, info: [, red, type] } = view.image;
        if (format !== 'r32uint' && format !== 'r32float') throw new Error('Unexpected readback format ' + format);
        let single = this.#singleChannel.get(format);
        if (single === undefined) {
            single = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === red &&
                gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === type;
            this.#singleChannel.set(format, single);
        }
        const components = single ? red : format === 'r32uint' ? gl.RGBA_INTEGER : gl.RGBA;
        const count = pitch * height;
        const length = single ? count : count * 4;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
        // Match the store to the transfer. A partial read of a larger store
        // can discard the browser's asynchronous readback copy.
        gl.bufferData(gl.PIXEL_PACK_BUFFER, length * 4, gl.STREAM_READ);
        gl.pixelStorei(gl.PACK_ROW_LENGTH, pitch);
        gl.readPixels(0, 0, width, height, components, type, 0);
        gl.pixelStorei(gl.PACK_ROW_LENGTH, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        target.pending = async destination => {
            await this.completed();
            if (this.stopped) return;
            // Merging is synchronous after the fence. Reuse the decode space
            // even if multiple completed reads arrive in a single turn.
            if (fold && this.#records.length < count) this.#records = new Uint32Array(count);
            const values = fold ? this.#records.subarray(0, count) : destination.words;
            if (!single && this.#rgba.length < length) this.#rgba = new Uint32Array(length);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, single ? values : this.#rgba, 0, length);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            this.#idle.push(pbo);
            if (!single) for (let i = 0; i < count; i++) values[i] = this.#rgba[4 * i];
            fold?.(values, destination.words);
        };
    }
}

// These two passes use workgroup/global atomics in WebGPU. The GL fragment
// stage emits one compact record per sampled pixel, then the same reductions
// run over the completed pixel-pack buffer without a synchronous readPixels.
export function reduceMips(values: Uint32Array, out: Uint32Array, looks: number) {
    out.fill(0);
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (!(v & 0x80000000)) {
            if (v) {
                const node = (v - 1) & 8191;
                out[looks * 2 + (node >>> 5)] |= 1 << (node & 31);
            }
            continue;
        }
        const look = v & 131071;
        if (look >= looks) continue;
        const at = look * 2;
        out[at] = Math.max(out[at], ((v >>> 17) & 127) + 1);
        out[at + 1] = Math.max(out[at + 1], ((v >>> 24) & 127) + 1);
    }
}

export function reduceHistogram(values: Uint32Array, out: Uint32Array) {
    out.fill(0);
    for (let i = 0; i < values.length; i++) {
        const v = values[i];
        const at = v >>> 24;
        out[at] += v & 4095;
        out[Math.min(at + 1, 15)] += (v >>> 12) & 4095;
    }
}
