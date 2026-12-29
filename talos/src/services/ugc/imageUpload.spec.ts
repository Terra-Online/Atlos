// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { prepareClientUploadImage } from './imageUpload';

const vp8 = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v02aAA=', 'base64');
const vp8l = Buffer.from('UklGRhoAAABXRUJQVlA4TA4AAAAvAAAAAAcQEf0PRET/Aw==', 'base64');
const extended = Buffer.concat([
    Buffer.from('RIFF6\0\0\0WEBPVP8X\n\0\0\0'), Buffer.alloc(10),
    Buffer.from('ICCP\x01\0\0\0x\0'), vp8l.subarray(12),
]);

afterEach(() => vi.unstubAllGlobals());

it.each([
    [vp8l, 1, true],
    [extended, 1, true],
    [vp8, 1, false],
    [vp8l, 2160, false],
    [Buffer.alloc(4 * 1024 * 1024), 1, false],
] as const)('prepares WebP upload %#', async (bytes, width, convert) => {
    const file = new File([bytes], 'test.webp', { type: 'image/webp' });
    const bitmap = vi.fn(() => ({ width, height: 1, close: vi.fn() }));
    const toBlob = vi.fn((callback: BlobCallback) => callback(new Blob([vp8], { type: 'image/webp' })));
    vi.stubGlobal('createImageBitmap', bitmap);
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage: vi.fn() }), toBlob }) });
    const result = await prepareClientUploadImage(file);
    expect(result === file).toBe(!convert);
    if (convert) expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/webp', 0.8);
    if (bytes.length === 4 * 1024 * 1024) expect(bitmap).not.toHaveBeenCalled();
});
