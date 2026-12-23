import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  deterministicGzip,
  getCacheControl,
  needsCacheControlCheck,
  prepareUploadPayload,
  shouldPrecompressGzip,
} from './cdn-object-policy.mjs';

const regionMesh = 'layer/regions/map01_lv006-0123456789ab.bin';
const dial = 'layer/dial/0123456789abcdef';
const dialMesh = `${dial}/assets/meshes-fedcba987654.bin`;

test('cache control distinguishes versioned assets, archives, HTML and mutable data', () => {
  const cases = [
    ['public, max-age=31536000, immutable', [
      'assets/app-hash.js',
      'layer/assets/app-hash.js',
      'intel/assets/app-hash.css',
      'me\\assets\\app-hash.js',
      regionMesh,
      'layer/regions/1234567890abcdef/world.json',
      dialMesh,
      `${dial}/manifest.json`,
    ]],
    ['public, max-age=604800', ['files/archive/index.html', 'files/archive/image.webp']],
    ['no-cache, no-store, must-revalidate', ['index.html', 'layer/index.html', 'me/index.html']],
    ['public, max-age=3600', [
      'layer/regions/world.json',
      'layer/regions/world-0123456789ab.json',
      'layer/regions/world.bin',
      'layer/dial/current/manifest.json',
      'layer/dial/0123456789abcde/manifest.json',
      'satellite/10/20/30.webp',
    ]],
  ];
  for (const [expected, keys] of cases) {
    for (const key of keys) assert.equal(getCacheControl(key), expected, key);
  }
});

test('precompression only selects hashed region and versioned Dial meshes', () => {
  for (const key of [regionMesh, dialMesh, dialMesh.replaceAll('/', '\\')]) {
    assert.equal(shouldPrecompressGzip(key), true, key);
  }
  for (const key of [
    'layer/regions/world.bin',
    'layer/regions/world-0123456789a.bin',
    'layer/regions/world-0123456789aB.bin',
    'layer/regions/subdir/world-0123456789ab.bin',
    'layer/regions/world-0123456789ab.json',
    'layer/dial/current/assets/meshes-fedcba987654.bin',
    `${dial}/meshes-fedcba987654.bin`,
    `${dial}/assets/meshes.bin`,
    `${dial}/assets/app-fedcba987654.js`,
    `${dial}/assets/app-fedcba987654.css`,
    `${dial}/assets/icon-fedcba987654.svg`,
    `${dial}/assets/font-fedcba987654.woff2`,
    `${dial}/assets/texture-fedcba987654.webp`,
    `${dial}/assets/texture-fedcba987654.png`,
    'assets/meshes-fedcba987654.bin',
  ]) {
    assert.equal(shouldPrecompressGzip(key), false, key);
  }
});

test('cache metadata checks are limited to assets whose unchanged bytes need migration', () => {
  for (const key of ['layer/assets/app-hash.js', 'intel/assets/chunk-hash.css', 'me/assets/app-hash.js', `${dial}/manifest.json`]) {
    assert.equal(needsCacheControlCheck(key), true, key);
  }
  for (const key of ['assets/app-hash.js', regionMesh, dialMesh, 'clips/10/20/30.webp', 'satellite/10/20/30.webp']) {
    assert.equal(needsCacheControlCheck(key), false, key);
  }
});

test('gzip uses a normalized header and round trips arbitrary bytes deterministically', () => {
  const original = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 256));
  const compressed = deterministicGzip(original);

  assert.deepEqual(compressed, deterministicGzip(original));
  assert.equal(compressed.readUInt32LE(4), 0);
  assert.equal(compressed[9], 255);
  assert.ok(gunzipSync(compressed).equals(original));
});

test('a versioned mesh upload carries gzip metadata for the actual bytes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'atlos-mesh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'mesh.bin');
  const bytes = Buffer.from([0, 1, 2, 3]);
  await writeFile(file, bytes);
  const payload = await prepareUploadPayload(regionMesh, file, bytes.length);
  assert.equal(payload.contentEncoding, 'gzip');
  assert.equal(payload.contentType, 'application/octet-stream');
  assert.equal(payload.md5, createHash('md5').update(payload.body).digest('hex'));
  assert.deepEqual(gunzipSync(payload.body), bytes);
});

test('raw payload preparation leaves file reads and MD5 to the caller', async () => {
  const payload = await prepareUploadPayload('clips/10/tile.webp', '/nonexistent/tile.WEBP', 1234);
  assert.deepEqual(payload, {
    compressed: false,
    size: 1234,
    contentEncoding: undefined,
    contentType: 'image/webp',
  });
});

const dist = fileURLToPath(new URL('../../dist/oss/', import.meta.url));
for (const family of ['regions', 'dial']) {
  test(`built ${family} mesh uses reproducible, byte-exact gzip`, async (t) => {
    const familyDir = join(dist, 'layer', family);
    const sample = existsSync(familyDir) && readdirSync(familyDir, { recursive: true })
      .sort()
      .find((entry) => shouldPrecompressGzip(`layer/${family}/${entry}`));
    if (!sample) {
      t.skip(`dist/oss/layer/${family} has no versioned mesh fixture`);
      return;
    }

    const localPath = join(familyDir, sample);
    const original = readFileSync(localPath);
    const payload = await prepareUploadPayload(`layer/${family}/${sample}`, localPath, original.length);

    assert.equal(payload.compressed, true);
    assert.equal(payload.contentEncoding, 'gzip');
    assert.equal(payload.contentType, 'application/octet-stream');
    assert.equal(payload.size, payload.body.length);
    assert.equal(payload.md5, createHash('md5').update(payload.body).digest('hex'));
    assert.ok(payload.body.equals(deterministicGzip(original)), 'repeated gzip bytes match');
    assert.ok(gunzipSync(payload.body).equals(original), 'decoded bytes match the built mesh');
  });
}
