/* global localStorage, document, window, GPUCanvasContext, GPUDevice, GPUAdapter, GPU, HTMLCanvasElement */
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { hash } from 'node:crypto';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { brotliDecompressSync } from 'node:zlib';
import { createNetworkTrace } from './lib/network-trace.mjs';
import { encodePointIdToken } from '../src/services/routing/pointToken.ts';
import { regionCatalog } from '../src/services/noclip/regionDelivery.ts';

// The production viewer has no development workload API. Drive the same
// point URL, HUD and keyboard controls a player uses, without route requests.
const { values } = parseArgs({
    options: {
        url: { type: 'string' },
        out: { type: 'string' },
        rounds: { type: 'string', default: '1' },
        mbps: { type: 'string', default: '50' },
        trim: { type: 'string' },
        flight: { type: 'string', default: 'out' },
        'roam-seconds': { type: 'string' },
        seed: { type: 'string', default: '73' },
        catalog: { type: 'string' },
        samples: { type: 'string' },
        headed: { type: 'boolean' },
        'core-limits': { type: 'boolean' },
        'core-features': { type: 'boolean' },
        webgl2: { type: 'boolean' },
        size: { type: 'string', default: '1440x920' },
        dpr: { type: 'string', default: '1' },
    },
});
const rounds = Number(values.rounds);
const mbps = Number(values.mbps);
const trim =
    values.trim === undefined
        ? values.flight === 'indoor'
            ? 1.2
            : null
        : Number(values.trim);
if (
    !values.url ||
    !values.out ||
    !['out', 'return', 'city', 'roam', 'indoor', 'none'].includes(values.flight)
)
    throw new Error(
        'Supply --url <World URL> --out <directory> [--size 3024x1964 --dpr 2] [--flight out|return|city|roam|indoor|none] [--trim 40] [--seed 73] [--roam-seconds 60] [--core-limits] [--core-features] [--webgl2]',
    );
if (values.webgl2 && (values['core-limits'] || values['core-features']))
    throw new Error('WebGPU core limits and features do not apply to --webgl2');
if (
    !Number.isSafeInteger(rounds) ||
    rounds < 1 ||
    !Number.isFinite(mbps) ||
    mbps <= 0
)
    throw new Error(
        'Expected a positive integer round count and a positive bandwidth',
    );
if (trim !== null && (!Number.isFinite(trim) || trim < 0.5 || trim > 5000))
    throw new Error('Invalid flight speed trim');
const target = new URL(values.url);
if (target.searchParams.has('planRoute'))
    throw new Error('Use a point without route planning');
const out = resolve(values.out);
await mkdir(out, { recursive: true });
const dpr = Number(values.dpr);
const [width, height] = values.size.split('x').map(Number);
if (
    !/^\d+x\d+$/.test(values.size) ||
    !Number.isFinite(dpr) ||
    dpr <= 0 ||
    ![width / dpr, height / dpr].every((n) => n > 0 && Number.isSafeInteger(n))
)
    throw new Error('Use a physical pixel size divisible by DPR');
const viewport = { width: width / dpr, height: height / dpr };
const seed = Number(values.seed);
const roamSeconds = Number(values['roam-seconds'] ?? 60);
if (
    (values['roam-seconds'] !== undefined && values.flight !== 'roam') ||
    !Number.isSafeInteger(roamSeconds * 1000) ||
    roamSeconds <= 3.2
)
    throw new Error(
        'Use --roam-seconds with --flight roam and allow time beyond the initial 3.2-second ascent',
    );
if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error('Expected an unsigned 32-bit seed');

// Rank stable point ids independently of release, manifest order and camera
// quality. Extra scene representatives must never enter the random average.
async function samplePoints() {
    if (values.catalog === undefined && values.samples === undefined)
        return [null];
    const count = Number(values.samples);
    if (
        !values.catalog ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        !['none', 'indoor'].includes(values.flight)
    )
        throw new Error(
            'Use --catalog <index.json or index-HASH.bin> --samples <count> --flight none|indoor',
        );
    const bytes = await readFile(values.catalog);
    const catalog = JSON.parse(
        values.catalog.endsWith('.bin') ||
            /\/v\d+\/index\.json$/.test(values.catalog)
            ? brotliDecompressSync(bytes)
            : bytes,
    );
    const edition =
        catalog.delivery?.version === 3
            ? regionCatalog(catalog.delivery.mount)
            : undefined;
    if (edition && !resolve(values.catalog).endsWith('/' + edition))
        throw new Error('Catalog does not match its region edition');
    const all = Object.keys(catalog.pointIndex)
        .map((id) => {
            const token = encodePointIdToken(id);
            const scene = catalog.pointScenes?.[id];
            if (!token || !scene || !Object.hasOwn(catalog.packages, scene))
                throw new Error('Missing preview binding for ' + id);
            return {
                id,
                token,
                scene,
                zone: catalog.pointIndex[id],
                key: hash('sha256', 'preview-' + seed + '/' + id),
            };
        })
        .sort((a, b) => a.key.localeCompare(b.key));
    if (count > all.length) throw new Error('Sample exceeds point count');
    const chosen = all.slice(0, count);
    const scenes = new Set(chosen.map((p) => p.scene));
    for (const scene of Object.keys(catalog.packages)) {
        const extra = all.find((p) => p.scene === scene);
        if (!scenes.has(scene) && extra) chosen.push(extra);
    }
    return chosen.map(({ id, token, scene, zone }, i) => ({
        id,
        token,
        scene,
        zone,
        coverageOnly: i >= count,
        release: catalog.release,
        edition,
    }));
}
const points = await samplePoints();

// Independent of coordinates and renderer internals. Use the same timed
// inputs on both builds, including reversals and turns without translation.
async function roam(page, flight, sample) {
    let state = seed;
    const random = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 4294967296;
    };
    const canvas = page.locator('canvas.viewport');
    const start = flight[0].ms;
    await page.mouse.move(610, 450);
    await page.mouse.down();
    let pitch = 0;
    let turns = 0;
    const hold = async (key, until) => {
        if (key) await page.keyboard.down(key);
        while (flight.at(-1).ms < start + until) {
            await page.waitForTimeout(
                Math.min(250, start + until - flight.at(-1).ms),
            );
            flight.push(await sample());
        }
        if (key) await page.keyboard.up(key);
    };
    await hold('Space', 3200);
    let until = 3200;
    const duration = roamSeconds * 1000;
    while (until < duration) {
        const yaw = (random() < 0.5 ? -1 : 1) * (0.6 + 2.5 * random());
        const nextPitch = Math.round((random() - 0.5) * 310);
        await canvas.dispatchEvent('pointermove', {
            movementX: Math.round(yaw / 0.0022),
            movementY: nextPitch - pitch,
            pointerId: 1,
            bubbles: true,
        });
        pitch = nextPitch;
        turns++;
        const pause = turns % 5 === 0;
        until = Math.min(
            duration,
            until + (pause ? 450 : 1200 + random() * 2300),
        );
        await hold(pause ? null : random() < 0.5 ? 'a' : 'd', until);
    }
    await page.mouse.up();
    return turns;
}

// Free flight can cross the terrain on a long straight run. Use position
// thresholds for the turns so a slower device follows the same city blocks.
async function cityFlight(page, flight, sample) {
    const start = flight[0];
    if (
        !start.xyz ||
        Math.hypot(...start.xyz.map((v, i) => v - [-602.7, 248.8, -218.9][i])) >
            1
    )
        throw new Error('The city circuit starts at the Wuling point /0uQGf5a');
    const canvas = page.locator('canvas.viewport');
    await page.mouse.move(610, 450);
    await page.mouse.down();
    await page.keyboard.down('Space');
    await page.waitForTimeout(2750);
    await page.keyboard.up('Space');
    flight.push(await sample());
    await page.keyboard.down('d');
    let turns = 0;
    while (flight.at(-1).ms - start.ms < 60000) {
        const remaining = 60000 - (flight.at(-1).ms - start.ms);
        await page.waitForTimeout(Math.min(250, remaining));
        const row = await sample();
        flight.push(row);
        const [x, , z] = row.xyz;
        if (x < -645 || x > -190 || z < -550 || z > -128)
            throw new Error('Flight left the Wuling circuit at ' + row.pose);
        if ([z <= -470, x <= -563, z >= -190, x >= -252][turns % 4]) {
            // Pointer movement uses 0.0022 radians per pixel in noclip-controls.
            const yaw = turns === 0 ? (3 * Math.PI) / 4 : Math.PI / 2;
            await canvas.dispatchEvent('pointermove', {
                movementX: Math.round(yaw / 0.0022),
                movementY: 0,
                pointerId: 1,
                bubbles: true,
            });
            turns++;
        }
    }
    await page.keyboard.up('d');
    await page.mouse.up();
    return turns;
}

function installProbe({ coreLimits, coreFeatures, webgl2 }) {
    localStorage.removeItem('world-view');
    performance.setResourceTimingBufferSize(10000);
    const frames = [];
    let raster, gpuError, gpu, gl;
    let repeated = 0;
    window.previewProbe = {
        frames,
        get gpu() {
            if (webgl2) {
                if (!gl || !frames.length) throw new Error('No WebGL2 presentations');
                const error = gl.getError();
                if (error) throw new Error('WebGL2 error 0x' + error.toString(16));
            }
            return gpu;
        },
        sample() {
            if (gpuError) throw new Error(gpuError);
            if (webgl2) {
                const alert = document.querySelector('[role="alert"]');
                if (alert) throw new Error(alert.textContent);
            }
            const labels = [...document.querySelectorAll('.stats dl div')];
            const hud = Object.fromEntries(
                labels.map((row) => [
                    row.firstChild.textContent,
                    row.lastChild.textContent,
                ]),
            );
            const camera = document.querySelector('[data-mesh-instances]');
            const canvas = document.querySelector('canvas.viewport');
            const pose =
                camera?.textContent ??
                document.querySelector('.camera p')?.textContent ??
                '';
            return {
                ms: performance.now(),
                raster,
                canvas: canvas && [canvas.width, canvas.height],
                baseSpeed: Number(camera?.dataset.baseSpeed) || 40,
                stream: camera
                    ? {
                          busy: camera.getAttribute('aria-busy') !== 'false',
                          meshes: Number(camera.dataset.meshInstances),
                          textured: Number(camera.dataset.texturedDraws),
                          failed: Number(camera.dataset.failed),
                      }
                    : null,
                repeated,
                pose,
                xyz: pose
                    .match(/-?\d+\.\d+/g)
                    ?.slice(0, 3)
                    .map(Number),
                target: !!document.querySelector('.oem-target'),
                status: document.querySelector('.oem-status')?.textContent,
                hud,
            };
        },
    };

    if (webgl2) {
        // Reproduce an exposed WebGPU API that cannot supply any adapter.
        // Only observe the viewer's canvas. The minimap also uses WebGL.
        if (navigator.gpu) GPU.prototype.requestAdapter = async () => null;
        const get = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
            const context = get.call(this, kind, ...args);
            if (kind !== 'webgl2' || !context || context === gl || !this.classList.contains('viewport'))
                return context;
            gl = context;
            gpu = {
                backend: 'webgl2',
                limits: {
                    maxDrawBuffers: gl.getParameter(gl.MAX_DRAW_BUFFERS),
                    maxTextureImageUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
                },
            };
            this.addEventListener('webglcontextlost', () => { gpuError = 'WebGL2 context lost'; });
            // Both the native and packed G-buffers attach scene depth and
            // at least four colors. Track the viewport on those passes.
            const depth = new WeakSet(), scene = new WeakSet();
            let draw, read;
            const bind = gl.bindFramebuffer, attach = gl.framebufferTexture2D;
            const buffers = gl.drawBuffers, viewport = gl.viewport, blit = gl.blitFramebuffer;
            gl.bindFramebuffer = function (target, fb) {
                if (target !== gl.READ_FRAMEBUFFER) draw = fb;
                if (target !== gl.DRAW_FRAMEBUFFER) read = fb;
                return bind.call(this, target, fb);
            };
            gl.framebufferTexture2D = function (target, slot, ...rest) {
                if (draw && (slot === gl.DEPTH_ATTACHMENT || slot === gl.DEPTH_STENCIL_ATTACHMENT))
                    depth.add(draw);
                return attach.call(this, target, slot, ...rest);
            };
            gl.drawBuffers = function (list) {
                if (list.length >= 4 && depth.has(draw)) scene.add(draw);
                return buffers.call(this, list);
            };
            gl.viewport = function (x, y, w, h) {
                if (scene.has(draw)) raster = [w, h];
                return viewport.call(this, x, y, w, h);
            };
            // The final color blit to the default framebuffer presents a
            // frame. Shadow copies and streaming-only ticks never count.
            gl.blitFramebuffer = function (...args) {
                const result = blit.apply(this, args);
                if (read && draw === null && (args[8] & gl.COLOR_BUFFER_BIT))
                    frames.push(performance.now());
                return result;
            };
            return context;
        };
        return;
    }

    if (coreFeatures) {
        // Narrow what the viewer discovers. Keep validation and shader
        // compilation on the real device without granting optional features.
        const select = GPU.prototype.requestAdapter;
        GPU.prototype.requestAdapter = async function (options) {
            const adapter = await select.call(this, options);
            if (adapter) {
                const features = new Set([...adapter.features].filter(
                    (name) => name === 'core-features-and-limits',
                ));
                Object.defineProperty(adapter, 'features', { value: features });
            }
            return adapter;
        };
    }
    // Inspect the actual device. A second requestAdapter() can select a
    // different GPU and gives no information about the granted limits.
    const request = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (options) {
        const device = await request.call(
            this, coreLimits ? { ...options, requiredLimits: {} } : options,
        );
        const { info } = this;
        device.addEventListener('uncapturederror', ({ error }) => {
            gpuError ??= error.message || String(error);
        });
        gpu = {
            features: [...device.features],
            adapter: info?.vendor,
            architecture: info?.architecture,
            fallback: info?.isFallbackAdapter,
            limits: Object.fromEntries(Object.keys(options?.requiredLimits ?? {})
                .map((key) => [key, device.limits[key]])),
        };
        return device;
    };
    const create = GPUDevice.prototype.createTexture;
    GPUDevice.prototype.createTexture = function (descriptor) {
        const texture = create.call(this, descriptor);
        if (texture.label === 'gbuffer emission')
            raster = [texture.width, texture.height];
        return texture;
    };
    // An overlay may acquire the same swap-chain image again. Count each
    // image only once and exclude refreshes skipped by the GPU queue.
    const acquire = GPUCanvasContext.prototype.getCurrentTexture;
    const seen = new WeakSet();
    GPUCanvasContext.prototype.getCurrentTexture = function () {
        const result = acquire.call(this);
        if (seen.has(result)) repeated++;
        else {
            seen.add(result);
            frames.push(performance.now());
        }
        return result;
    };
}

function transfer(network) {
    const result = {
        bytes: 0,
        packageBytes: 0,
        requests: 0,
        cancelledBytes: 0,
        pending: 0,
    };
    for (const row of network.snapshot()) {
        if (!/^https?:/.test(row.url)) continue;
        result.bytes += row.observedTransferBytes;
        if (row.failed) result.cancelledBytes += row.observedTransferBytes;
        if (
            /\.czar(?:\?|$)/.test(row.url) ||
            /\/v\d+\/(?:assets|cells|light)\/[\w-]+\/\d+\.bin$/.test(row.url) ||
            /\/objects\/[a-f0-9]{64}\/\d+-\d+\.bin$/.test(row.url)
        ) {
            result.packageBytes += row.observedTransferBytes;
            result.requests++;
            if (!row.complete && !row.failed) result.pending++;
        }
    }
    return result;
}

// Chrome can report the worker request on the page session and its response
// on a different CDP target. Resource Timing estimates the response headers.
// Use it only where CDP has no response at all, including cached worker loads.
async function workerTransfer(page, network) {
    const urls = new Set(
        network
            .snapshot()
            .filter(
                (row) =>
                    !row.status &&
                    !row.complete &&
                    !row.failed &&
                    /-worker-[^/]+\.js$/.test(row.url),
            )
            .map((row) => row.url),
    );
    return page.evaluate(
        (names) =>
            names
                .flatMap((url) => performance.getEntriesByName(url, 'resource'))
                .reduce((total, row) => total + row.transferSize, 0),
        [...urls],
    );
}

function flightStats(samples, frames) {
    const first = samples[0],
        last = samples.at(-1);
    const seconds = (last.ms - first.ms) / 1000;
    const times = frames.filter((ms) => ms >= first.ms && ms < last.ms);
    const gaps = times
        .slice(1)
        .map((ms, i) => ms - times[i])
        .sort((a, b) => a - b);
    if (!gaps.length || samples.some((p) => p.xyz?.length !== 3))
        throw new Error('Missing frames or world positions during flight');
    const distance = samples
        .slice(1)
        .reduce(
            (sum, p, i) =>
                sum + Math.hypot(...p.xyz.map((v, j) => v - samples[i].xyz[j])),
            0,
        );
    if (distance < 1) throw new Error('Flight did not move');
    return {
        startMs: first.ms,
        endMs: last.ms,
        seconds,
        metres: distance,
        frames: times.length,
        repeated: last.repeated - first.repeated,
        fps: times.length / seconds,
        p50Ms: gaps[Math.ceil(0.5 * gaps.length) - 1],
        p95Ms: gaps[Math.ceil(0.95 * gaps.length) - 1],
        p99Ms: gaps[Math.ceil(0.99 * gaps.length) - 1],
        maxMs: gaps.at(-1),
        over50ms: gaps.filter((t) => t > 50).length,
        bytes: last.bytes - first.bytes,
        bytesPerMinute: ((last.bytes - first.bytes) * 60) / seconds,
        packageBytes: last.packageBytes - first.packageBytes,
        cancelledBytes: last.cancelledBytes - first.cancelledBytes,
    };
}

async function run(context, round, cache, point) {
    const page = await context.newPage();
    const dir = point ? resolve(out, point.token) : out;
    await mkdir(dir, { recursive: true });
    const base = resolve(dir, round + '-' + cache);
    const url = point ? new URL(point.token, target) : target;
    const expectsMarker = /\/[0-9A-Za-z]{7}$/.test(url.pathname);
    const result = {
        point,
        round,
        cache,
        events: {},
        errors: [],
        warnings: [],
        samples: [],
    };
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 30,
        downloadThroughput: mbps * 125000,
        uploadThroughput: 2000000,
    });
    const network = createNetworkTrace(cdp);
    let editionRelease;
    if (point?.edition) {
        page.on('response', (response) => {
            if (!new URL(response.url()).pathname.endsWith('/' + point.edition)) return;
            // A large cold open can evict the catalog body from CDP before
            // the scene settles. Read it while it is still in the inspector.
            editionRelease = response.json().then(
                (catalog) => catalog?.release,
                (error) => {
                    result.errors.push(error.message);
                    return null;
                },
            );
        });
    }
    page.on('pageerror', (e) => result.errors.push(e.message));
    page.on('console', (m) => {
        if (m.type() === 'error' && !m.location().url.endsWith('/favicon.ico'))
            result.errors.push(m.text());
        if (m.type() === 'warning' && result.warnings.length < 25)
            result.warnings.push(m.text());
    });
    await page.addInitScript(installProbe, {
        webgl2: !!values.webgl2,
        coreLimits: !!values['core-limits'],
        coreFeatures: !!values['core-features'],
    });
    const sample = async () => {
        const reading = await page.evaluate(() => window.previewProbe.sample());
        const row = { ...reading, ...transfer(network) };
        result.samples.push(row);
        if (row.stream?.failed || Number.parseInt(row.hud['failed blobs']) > 0)
            throw new Error('Failed blob reads');
        return row;
    };
    const capture = async (name) => {
        const start = await page.evaluate(() => performance.now());
        await page.screenshot({
            path: base + '-' + name + '.jpg',
            type: 'jpeg',
            quality: 86,
        });
        result.events[name] = {
            start,
            end: await page.evaluate(() => performance.now()),
        };
    };
    const settle = async (opening) => {
        const deadline = Date.now() + (opening ? 150000 : 45000);
        const shots = opening && cache === 'cold' ? [2000, 5000] : [];
        let quiet;
        while (Date.now() < deadline) {
            const row = await sample();
            const { hud, ms } = row;
            const meshes = row.stream
                ? row.stream.meshes > 0
                : /\([1-9]/.test(hud['instances (meshes)']);
            const textured = row.stream
                ? row.stream.textured > 0
                : /\([1-9]/.test(hud['draws (textured)']);
            const idle = row.stream
                ? !row.stream.busy
                : hud['queued / in flight'] === '0 / 0' &&
                  hud['decoding / uploading'] === '0 / 0';
            if (opening) {
                if (row.target) result.events.markerMs ??= ms;
                if (meshes) result.events.meshMs ??= ms;
                if (textured) result.events.texturedDrawMs ??= ms;
                if (ms >= shots[0] - 50) await capture('at-' + shots.shift());
            }
            if (
                idle &&
                !row.status &&
                !row.pending &&
                (!opening ||
                    ((!expectsMarker || row.target) && meshes && textured))
            ) {
                if (quiet?.bytes !== row.bytes) quiet = row;
                if (ms - quiet.ms >= 1000 && !shots.length) return quiet;
            } else quiet = null;
            const delay = shots.length
                ? Math.min(180, Math.max(10, shots[0] - ms - 50))
                : 200;
            await page.waitForTimeout(delay);
        }
        throw new Error('World did not settle, see the last recorded HUD');
    };
    try {
        await page.goto(url.href, { waitUntil: 'commit' });
        result.open = await settle(true);
        for (const size of [result.open.canvas, result.open.raster]) {
            if (size?.[0] !== width || size?.[1] !== height)
                throw new Error(
                    'Expected a native ' +
                        values.size +
                        ' canvas and G-buffer, got ' +
                        size,
                );
        }
        if (
            point &&
            !network.snapshot().some((r) => {
                const path = new URL(r.url).pathname;
                if (point.edition) return path.endsWith('/' + point.edition);
                return (
                    path.endsWith('/' + point.release + '/index.json') ||
                    (path.includes('/releases/' + point.release + '/') &&
                        path.endsWith('/' + values.catalog.split('/').at(-1)))
                );
            })
        )
            throw new Error(
                'The running viewer does not use the sampled release',
            );
        result.workerEstimate = await workerTransfer(page, network);
        if (point?.edition && (await editionRelease) !== point.release)
            throw new Error(
                'The running viewer loaded a different regional release',
            );
        if (cache === 'cold') await capture('settled');
        if (cache === 'cold' && values.flight !== 'none') {
            const baseSpeed = result.open.baseSpeed;
            const speed = trim ?? baseSpeed;
            if (speed !== baseSpeed) {
                // Use the actual Ctrl+wheel control to compare like distances
                // across builds with different frame pacing.
                await page.locator('canvas.viewport').dispatchEvent('wheel', {
                    ctrlKey: true,
                    deltaY:
                        (100 * Math.log(baseSpeed / speed)) / Math.log(1.15),
                });
            }
            const start = await sample();
            const flight = [start];
            let turns;
            if (values.flight === 'city') {
                turns = await cityFlight(page, flight, sample);
            } else if (values.flight === 'roam') {
                turns = await roam(page, flight, sample);
            } else if (values.flight === 'indoor') {
                // Short lateral strokes stay in the room. Alternating the
                // first key cancels drift from small input scheduling delays.
                for (let step = 0; step < 30; step++) {
                    const key = ['d', 'a', 'a', 'd'][step % 4];
                    await page.keyboard.down(key);
                    try {
                        do {
                            await page.waitForTimeout(180);
                            flight.push(await sample());
                        } while (
                            flight.at(-1).ms <
                            start.ms + (step + 1) * 1000
                        );
                    } finally {
                        await page.keyboard.up(key);
                    }
                }
            } else {
                let key = 'Space';
                await page.keyboard.down(key);
                for (const [next, until] of [
                    ['d', 2000],
                    [values.flight === 'out' ? 'd' : 'a', 31000],
                    [null, 60000],
                ]) {
                    do {
                        const remaining = until - (flight.at(-1).ms - start.ms);
                        await page.waitForTimeout(
                            Math.max(0, Math.min(500, remaining)),
                        );
                        flight.push(await sample());
                    } while (flight.at(-1).ms - start.ms < until);
                    if (key !== next) {
                        await page.keyboard.up(key);
                        if (next) await page.keyboard.down(next);
                        key = next;
                    }
                }
            }
            const frames = await page.evaluate(
                () => window.previewProbe.frames,
            );
            result.frames = frames;
            result.flight = flightStats(flight, frames);
            result.flight.trim = speed;
            if (turns !== undefined) result.flight.turns = turns;
            const tail = await settle(false);
            result.tail = {
                ms: tail.ms - flight.at(-1).ms,
                bytes: tail.bytes - flight.at(-1).bytes,
            };
            await capture('after');
        }
        const gpu = await page.evaluate(() => window.previewProbe.gpu);
        return {
            point,
            round,
            cache,
            ...gpu,
            settledHud: result.open.hud,
            stream: result.open.stream,
            raster: result.open.raster,
            canvas: result.open.canvas,
            fiveSecondBytes: result.samples.find((s) => s.ms >= 4950)?.bytes,
            events: result.events,
            openMs: result.open.ms,
            ...Object.fromEntries(
                Object.keys(transfer(network)).map((k) => [k, result.open[k]]),
            ),
            workerEstimate: result.workerEstimate,
            bytes: result.open.bytes + result.workerEstimate,
            flight: result.flight,
            tail: result.tail,
            errors: result.errors,
            warnings: result.warnings,
        };
    } finally {
        const requests = network
            .snapshot()
            .filter((r) => /^https?:/.test(r.url));
        await writeFile(
            base + '.json',
            JSON.stringify({ ...result, requests }),
        );
        await page.close();
    }
}

const browser = await chromium.launch({
    channel: 'chrome',
    headless: !values.headed,
    args: ['--force-device-scale-factor=' + dpr],
});
const report = {
    url: target.href,
    mbps,
    latencyMs: 30,
    viewport,
    dpr,
    browser: browser.version(),
    flight: values.flight,
    ...(values.flight === 'roam' || values.samples ? { seed } : {}),
    ...(values.flight === 'roam' ? { roamSeconds } : {}),
    trim,
    runs: [],
};
try {
    for (let round = 1; round <= rounds; round++) {
        for (const point of points) {
            const context = await browser.newContext({
                viewport,
                deviceScaleFactor: dpr,
                locale: 'en-US',
            });
            try {
                for (const cache of ['cold', 'warm']) {
                    const result = await run(context, round, cache, point);
                    report.runs.push(result);
                    await writeFile(
                        resolve(out, 'summary.json'),
                        JSON.stringify(report, null, 2),
                    );
                    console.log(JSON.stringify(result));
                    if (result.errors.length) process.exitCode = 1;
                }
            } finally {
                await context.close();
            }
        }
    }
} finally {
    await browser.close();
}
