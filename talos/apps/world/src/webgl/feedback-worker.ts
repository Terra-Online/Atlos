import { unpack, type Rect } from './feedback-data.ts';

interface Read {
    id: number;
    frame: VideoFrame;
    rects: Rect[];
}

// Non-shared VideoFrame.copyTo can block on the GPU process. Keep its
// destination in this worker. Transfer only the decoded 32-bit records.
let scratch = new Uint8Array(0);
self.onmessage = async ({ data: { id, frame, rects } }: MessageEvent<Read>) => {
    try {
        const rgb = frame.format === 'RGBA' || frame.format === 'RGBX';
        if (!rgb && frame.format !== 'BGRA' && frame.format !== 'BGRX')
            throw new Error('Expected lossless RGB data');
        const size = frame.allocationSize();
        const data = scratch.length >= size ? scratch : new Uint8Array(size);
        scratch = new Uint8Array(0);
        const [layout] = await frame.copyTo(data);
        const results = unpack(data, layout, rgb, rects);
        scratch = data;
        self.postMessage({ id, results }, { transfer: results.map(row => row.buffer) });
    } catch {
        self.postMessage({ id });
    } finally {
        frame.close();
    }
};
