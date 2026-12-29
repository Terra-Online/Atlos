import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

export const jpegDigest = bytes => createHash('sha256').update(bytes).digest('hex');

// Both candidates start from the same RGB samples and quality-80 quantization.
// A compact build always retains the smaller complete JPEG.
export async function writeJpeg(image, file, compact) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    let bytes;
    if (compact) {
      const [base, progressive] = await Promise.all([
        image.clone().jpeg({ quality: 80 }).toBuffer(),
        image.jpeg({ quality: 80, optimiseScans: true }).toBuffer(),
      ]);
      bytes = progressive.length < base.length ? progressive : base;
    } else {
      bytes = await image.jpeg({ quality: 80 }).toBuffer();
    }
    await fs.writeFile(temp, bytes);
    await fs.rename(temp, file);
    return compact ? null : jpegDigest(bytes);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}
