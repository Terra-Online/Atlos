import { deflateSync } from 'node:zlib';
import sharp from 'sharp';

/** Bake the three vector parts and a single 6 px shadow before deployment.
 * Canvas extraction can return privacy placeholders even for our own SVG. */
export async function bakeWatermark(file: string) {
    const scale = 3;
    const blur = 6 * scale;
    const pad = 2 * blur;
    const { data, info: { width, height } } = await sharp(file, { density: 72 * scale })
        .resize(180 * scale)
        .ensureAlpha()
        .extend({ top: pad, bottom: pad, left: pad, right: pad, background: '#0000' })
        .raw()
        .toBuffer({ resolveWithObject: true });
    const shadow = await sharp(data, { raw: { width, height, channels: 4 } })
        .extractChannel('alpha').blur(blur / 2).raw().toBuffer();
    if (shadow.length !== width * height) throw new Error('Invalid badge mask');
    // Premultiplied source over the blurred black silhouette.
    for (let i = 0; i < shadow.length; i++) {
        const at = i * 4;
        const alpha = data[at + 3] / 255;
        for (let j = at; j < at + 3; j++) data[j] = Math.round(data[j] * alpha);
        data[at + 3] += Math.round(shadow[i] * (1 - alpha));
    }
    return { width, height, pad, scale, bytes: deflateSync(data, { level: 9 }).toString('base64') };
}
