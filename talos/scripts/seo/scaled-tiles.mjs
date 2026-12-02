import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { ROOT, CLIPS_DIR } from './config.mjs';
import { fileFingerprint } from './state.mjs';

// Node 22.15+ has native Zstandard. Node 20 builds use raw deflate.
const codec = zlib.zstdCompress ? 'zst' : 'deflate';
const compress = promisify(zlib.zstdCompress ?? zlib.deflateRaw);
const decompress = promisify(zlib.zstdDecompress ?? zlib.inflateRaw);
const pendingDirs = new Map();
const compression = zlib.zstdCompress
  ? { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } }
  : { level: 1 };

// Cache the unshaded raster across runs, floors and locales. Each source path
// has one slot. Both the digest and resizing recipe must match before reuse.
export async function readScaledTile(file, size, sharp) {
  const fingerprint = await fileFingerprint(file);
  const signature = Buffer.from(fingerprint.slice(fingerprint.lastIndexOf(':') + 1), 'hex');
  const cache = path.join(ROOT, '.cache/seo/tiles', 'rgb-' + size + '-' + sharp.versions.vips, path.relative(CLIPS_DIR, file) + '.' + codec);
  let bytes, channels;
  const cached = await fs.readFile(cache).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (cached && cached.subarray(0, 32).equals(signature)) {
    channels = cached[32];
    if (channels === 3 || channels === 4) {
      const length = size * size * channels;
      // A damaged or truncated cache file can be rebuilt from the source.
      bytes = await decompress(cached.subarray(33), { chunkSize: length + 1, maxOutputLength: length }).catch(() => undefined);
      if (bytes?.length !== length) bytes = undefined;
    }
  }
  if (!bytes) {
    const image = await sharp(file).toColourspace('srgb').resize(size, size, { fit: 'fill' })
      .raw().toBuffer({ resolveWithObject: true });
    channels = image.info.channels;
    bytes = image.data;
    const directory = path.dirname(cache);
    if (!pendingDirs.has(directory)) pendingDirs.set(directory, fs.mkdir(directory, { recursive: true }));
    await pendingDirs.get(directory);
    const temp = cache + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, Buffer.concat([signature, Buffer.from([channels]), await compress(bytes, compression)]));
      await fs.rename(temp, cache);
    } catch (error) {
      await fs.rm(temp, { force: true });
      throw error;
    }
  }
  return { input: bytes, raw: { width: size, height: size, channels } };
}
