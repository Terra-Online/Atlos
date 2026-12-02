import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { blit, darken } from './raster.mjs';
import { jpegDigest, writeJpeg } from './jpeg.mjs';

const { background, mask, width, height, nativePath, tileSize, compact } = workerData;
const native = nativePath && createRequire(import.meta.url)(nativePath);
const asBuffer = view => Buffer.from(view.buffer, view.byteOffset, view.byteLength);
const base = background && asBuffer(background);
const tiles = new Map();
let sharp, frame;

function maskRows() {
  const rows = Buffer.allocUnsafe(height);
  for (let y = 0; y < height; y++) {
    rows[y] = mask[y * width];
    for (let x = 1; x < width; x++) if (mask[y * width + x] !== rows[y]) return asBuffer(mask);
  }
  return rows;
}
const alpha = mask && maskRows();

async function encoder() {
  if (!sharp) {
    sharp = (await import('sharp')).default;
    sharp.concurrency(workerData.sharpConcurrency ?? 1);
  }
  return sharp;
}

// Slot state is 0 (empty), 1 (decoding), or the published channel count.
// Negative values distinguish a Sharp-only source from a failed decode.
const batchTiles = new Map();
function sharedTile(source, slot) {
  if (batchTiles.has(slot)) return batchTiles.get(slot);
  const state = new Int32Array(slot, 0, 1);
  const output = Buffer.from(slot, 4);
  if (Atomics.load(state, 0) === 0 && Atomics.compareExchange(state, 0, 0, 1) === 0) {
    try { Atomics.store(state, 0, native.decodeTile(asBuffer(source), tileSize, output) ?? -1); }
    catch (error) { Atomics.store(state, 0, -2); throw error; }
    finally { Atomics.notify(state, 0); }
  } else if (Atomics.load(state, 0) === 1) {
    // A worker lost during a decode must not leave the other lanes blocked.
    if (Atomics.wait(state, 0, 1, 30000) === 'timed-out') throw new Error('Timed out decoding an OG tile');
  }
  const channels = Atomics.load(state, 0);
  if (channels === -2) throw new Error('Could not decode shared OG tile');
  if (channels < 0) return null;
  const result = { input: output.subarray(0, tileSize * tileSize * channels), raw: { width: tileSize, height: tileSize, channels } };
  batchTiles.set(slot, result);
  return result;
}

async function tile(file, source, dim, slot) {
  if (native) {
    const result = sharedTile(source, slot);
    if (result) return { ...result, dim };
  }
  const key = dim ? file + ':dim' : file;
  let value = tiles.get(key);
  if (value) tiles.delete(key);
  else if (dim) {
    const normal = await tile(file, source, false, slot);
    const input = Buffer.from(normal.input);
    for (let i = 0; i < input.length; i += normal.raw.channels) {
      input[i] >>= 1;
      input[i + 1] >>= 1;
      input[i + 2] >>= 1;
    }
    value = { input, raw: normal.raw };
  } else {
    const { data, info } = await (await encoder())(asBuffer(source)).toColourspace('srgb')
      .resize(tileSize, tileSize, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
    value = { input: data, raw: info };
  }
  tiles.set(key, value);
  if (tiles.size > 48) tiles.delete(tiles.keys().next().value);
  return value;
}

async function render(job) {
  const layers = [];
  for (const { file, source, dim, left, top, slot } of job.tiles) {
    layers.push({ ...await tile(file, source, dim, slot), left, top });
  }
  const tileCount = layers.length;
  for (const layer of job.overlays) layers.push({ ...layer, input: asBuffer(layer.input) });
  if (native) {
    const buffers = [base, alpha], bounds = new Int32Array(3 + 5 * layers.length);
    bounds.set([width, height, tileCount]);
    for (const [i, { input, left, top, raw, dim }] of layers.entries()) {
      buffers.push(input);
      bounds.set([left, top, raw.width, raw.channels, Number(!!dim)], 3 + i * 5);
    }
    const bytes = native.render(buffers, bounds, job.file, job.file + '.' + randomUUID() + '.tmp', compact);
    return bytes && jpegDigest(bytes);
  } else {
    frame ??= Buffer.allocUnsafe(base.length);
    base.copy(frame);
    for (let i = 0; i < tileCount; i++) blit(frame, width, height, layers[i]);
    darken(frame, mask);
    for (let i = tileCount; i < layers.length; i++) blit(frame, width, height, layers[i]);
    return writeJpeg((await encoder())(frame, { raw: { width, height, channels: 3 } }), job.file, compact);
  }
}

parentPort.on('message', async jobs => {
  try {
    const results = [];
    for (const job of jobs) {
      if (!workerData.repack) {
        results.push(await render(job));
        continue;
      }
      let input;
      try { input = readFileSync(job.file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const ready = input && jpegDigest(input) === job.digest &&
        native.repack(input, width, height, job.file, job.file + '.' + randomUUID() + '.tmp');
      results.push(ready ? null : false);
    }
    parentPort.postMessage(results);
  } catch (error) { parentPort.postMessage(error); }
  finally { batchTiles.clear(); }
});
