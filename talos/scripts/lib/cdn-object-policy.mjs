import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { normalizeObjectKey } from '../tile-index.js';

// Intersect with the publisher's own inventory. A plan must never supply
// arbitrary filesystem paths or object keys to an uploader.
export async function selectUploads(files) {
  const plan = process.env.ATLOS_RELEASE_CHANGES;
  if (!plan) return { files, reconcile: null };
  const { changed, reconcile } = JSON.parse(await readFile(plan, 'utf8'));
  if (!Array.isArray(changed) || !Array.isArray(reconcile)) throw new Error('Invalid release change list.');
  const keys = new Set(changed);
  const selected = files.filter(file => keys.has(normalizeObjectKey(file)));
  return { files: selected, reconcile: new Set(reconcile) };
}

const REGION_MESH = /^layer\/regions\/[^/]+-[a-f0-9]{12}\.bin$/;
const REGION_MANIFEST = /^layer\/regions\/[a-f0-9]{16}\/[^/]+\.json$/;
const DIAL_MESH = /^layer\/dial\/[a-f0-9]{16}\/assets\/[^/]+-[a-f0-9]{12}\.bin$/;
const VERSIONED_APP_ASSET = /^(?:(?:layer|intel|me)\/assets\/|layer\/dial\/[a-f0-9]{16}\/)/;
const BINARY_TYPE = 'application/octet-stream';

const mimeTypes = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

/** Select cache headers using the object path relative to the release root. */
export function getCacheControl(relativePath) {
  const key = normalizeObjectKey(relativePath);
  if (key.startsWith('assets/') || REGION_MESH.test(key) || REGION_MANIFEST.test(key) || VERSIONED_APP_ASSET.test(key)) {
    return 'public, max-age=31536000, immutable';
  }
  if (key.startsWith('files/')) return 'public, max-age=604800';
  if (key.endsWith('.html')) return 'no-cache, no-store, must-revalidate';
  return 'public, max-age=3600';
}

/** Versioned meshes use gzip because their binary MIME type bypasses edge compression. */
export function shouldPrecompressGzip(relativePath) {
  const key = normalizeObjectKey(relativePath);
  return REGION_MESH.test(key) || DIAL_MESH.test(key);
}

/** Check metadata on objects whose cache policy can change while their bytes stay the same. */
export function needsCacheControlCheck(relativePath) {
  const key = normalizeObjectKey(relativePath);
  return VERSIONED_APP_ASSET.test(key) && !DIAL_MESH.test(key);
}

export function deterministicGzip(buffer) {
  const compressed = gzipSync(buffer, { level: 9 });
  // Normalize the gzip timestamp and OS fields so they cannot change the upload ETag.
  compressed.fill(0, 4, 8);
  compressed[9] = 255;
  return compressed;
}

/** Describe the bytes sent to storage. Raw files stay on disk until needed. */
export async function prepareUploadPayload(relativePath, localPath, fileSize) {
  if (!shouldPrecompressGzip(relativePath)) {
    return {
      compressed: false,
      size: fileSize,
      contentEncoding: undefined,
      contentType: mimeTypes[extname(localPath).toLowerCase()] || BINARY_TYPE,
    };
  }

  const body = deterministicGzip(await readFile(localPath));
  return {
    compressed: true,
    body,
    size: body.length,
    md5: createHash('md5').update(body).digest('hex'),
    contentEncoding: 'gzip',
    contentType: BINARY_TYPE,
  };
}

export async function calculateFileMd5(localPath) {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(localPath)) hash.update(chunk);
  return hash.digest('hex');
}
