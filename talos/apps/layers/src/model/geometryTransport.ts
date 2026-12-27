import type { GeometrySize } from './region.ts';

export const validCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value % 3 === 0;

export function isGeometrySize(size: unknown): size is GeometrySize {
    return !!size && typeof size === 'object' && 'positions' in size && 'indices' in size &&
        validCount(size.positions) && validCount(size.indices) &&
        (!('indexType' in size) || size.indexType === undefined || size.indexType === 'u16' || size.indexType === 'u32');
}

// ALT1, then a checksum of the original aligned words. The payload occupies
// exactly the original number of bytes, including each Uint16 alignment gap.
const magic = 0x31544c41;
const header = 8;

function checksum(view: DataView): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < view.byteLength; i += 4) hash = Math.imul(hash ^ view.getUint32(i, true), 0x01000193);
    return hash >>> 0;
}

function byteLength(parts: readonly GeometrySize[], error: string): number {
    if (!Array.isArray(parts)) throw new Error(error);
    let size = 0;
    for (const part of parts) {
        if (!isGeometrySize(part)) throw new Error(error);
        const { positions, indices, indexType } = part;
        size += positions * 4 + (indexType === 'u16' ? Math.ceil(indices / 2) * 4 : indices * 4);
    }
    if (!Number.isSafeInteger(size)) throw new Error(error);
    return size;
}

// Positions are three independent columns of Float32 *bits*. Integer deltas
// preserve signed zero and every mantissa bit, with no quantization.
function columns(input: Uint8Array, parts: readonly GeometrySize[], error: string,
    visit?: (start: number, plane: number, count: number, stride: number) => void) {
    let offset = 0;
    for (const { positions, indices, indexType } of parts) {
        const vertices = positions / 3;
        for (let axis = 0; axis < 3; axis++) {
            visit?.(offset + axis * 4, offset + axis * vertices * 4, vertices, 12);
        }
        offset += positions * 4;
        const width = indexType === 'u16' ? 2 : 4;
        visit?.(offset, offset, indices, width);
        offset += indices * width;
        if (width === 2 && indices % 2) {
            if (input[offset] || input[offset + 1]) throw new Error(error);
            offset += 2;
        }
    }
}

/** Put like-order bytes of ZigZag deltas together for the CDN's normal gzip pass. */
export function encodeTransport(bytes: Uint8Array, parts: readonly GeometrySize[], error: string): Uint8Array {
    if (bytes.length !== byteLength(parts, error)) throw new Error(error);
    const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const output = new Uint8Array(header + bytes.length);
    const prefix = new DataView(output.buffer);
    prefix.setUint32(0, magic, true);
    prefix.setUint32(4, checksum(source), true);
    const packed = output.subarray(header);
    columns(bytes, parts, error, (start, plane, count, stride) => {
        let previous = 0;
        for (let i = 0, at = start; i < count; i++, at += stride) {
            const value = stride === 2 ? source.getUint16(at, true) : source.getUint32(at, true);
            // Wrap to signed 16 bits before ZigZag so 0 <-> 65535 is a one-step delta.
            const delta = stride === 2 ? (value - previous) << 16 >> 16 : (value - previous) | 0;
            previous = value;
            const encoded = (delta << 1) ^ (delta >> 31);
            packed[plane + i] = encoded;
            packed[plane + count + i] = encoded >>> 8;
            if (stride !== 2) {
                packed[plane + 2 * count + i] = encoded >>> 16;
                packed[plane + 3 * count + i] = encoded >>> 24;
            }
        }
    });
    return output;
}

/** Local and legacy meshes have no header, even if the first Float32 happens to match the magic. */
export function decodeTransport(bytes: ArrayBuffer, parts: readonly GeometrySize[], error: string): ArrayBuffer {
    const size = byteLength(parts, error);
    if (bytes.byteLength === size) {
        columns(new Uint8Array(bytes), parts, error);
        return bytes;
    }
    const prefix = new DataView(bytes);
    if (bytes.byteLength !== size + header || prefix.getUint32(0, true) !== magic) throw new Error(error);
    const packed = new Uint8Array(bytes, header);
    const output = new ArrayBuffer(size);
    const words = new Uint32Array(output);
    const shorts = new Uint16Array(output);
    columns(packed, parts, error, (start, plane, count, stride) => {
        let previous = 0;
        const end = plane + count;
        if (stride === 2) {
            for (let i = plane, at = start / 2; i < end; i++, at++) {
                const delta = packed[i] | (packed[i + count] << 8);
                previous = (previous + ((delta >>> 1) ^ -(delta & 1))) | 0;
                shorts[at] = previous;
            }
        } else {
            for (let i = plane, at = start / 4; i < end; i++, at += stride / 4) {
                const delta = packed[i] | (packed[i + count] << 8) |
                    (packed[i + 2 * count] << 16) | (packed[i + 3 * count] << 24);
                previous = (previous + ((delta >>> 1) ^ -(delta & 1))) | 0;
                words[at] = previous;
            }
        }
    });
    if (checksum(new DataView(output)) !== prefix.getUint32(4, true)) throw new Error(error);
    return output;
}
