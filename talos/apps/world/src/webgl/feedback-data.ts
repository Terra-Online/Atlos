export type Rect = [width: number, height: number];

// Four opaque RGB pixels hold three complete 32-bit records. The two extra
// pixels validate both ends of every row, including in odd-width viewports.
export const packedWidth = (width: number) => Math.ceil(width / 3) * 4 + 2;

export function unpack(data: Uint8Array, { offset, stride }: PlaneLayout, rgb: boolean, rects: Rect[]) {
    const r = rgb ? 0 : 2, b = 2 - r;
    const height = rects.reduce((total, rect) => total + rect[1], 0);
    const flip = data[offset + r] !== 17 || (height > 1 && data[offset + stride + r] !== 30);
    const results: Uint32Array<ArrayBuffer>[] = [];
    let top = 0;
    for (const [w, h] of rects) {
        const words = new Uint32Array(w * h);
        const end = (packedWidth(w) - 1) * 4;
        for (let y = 0; y < h; y++) {
            const signature = ((top + y) * 13 + 17) & 255;
            const row = offset + (flip ? height - 1 - top - y : top + y) * stride;
            if (data[row + r] !== signature || data[row + 1] !== (signature ^ 255) || data[row + b] !== 165 ||
                data[row + end + r] !== (signature ^ 255) || data[row + end + 1] !== signature || data[row + end + b] !== 90)
                throw new Error('Unexpected colour or orientation');
            let i = row + 4;
            for (let x = 0; x < w; x += 3, i += 16) {
                const at = y * w + x;
                words[at] = data[i + r] | data[i + 1] << 8 | data[i + b] << 16 | data[i + 4 + r] << 24;
                if (x + 1 < w) words[at + 1] = data[i + 5] | data[i + 4 + b] << 8 |
                    data[i + 8 + r] << 16 | data[i + 9] << 24;
                if (x + 2 < w) words[at + 2] = data[i + 8 + b] | data[i + 12 + r] << 8 |
                    data[i + 13] << 16 | data[i + 12 + b] << 24;
            }
        }
        results.push(words);
        top += h;
    }
    return results;
}
