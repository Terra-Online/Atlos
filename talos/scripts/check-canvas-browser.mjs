/* global document, HTMLCanvasElement, Image, requestAnimationFrame, PointerEvent, MouseEvent */
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
    const page = await browser.newPage();
    await page.goto(process.env.ATLOS_DEV_URL ?? 'http://localhost:5173', { waitUntil: 'domcontentloaded' });
    const results = await page.evaluate(async () => {
        const { CanvasSpriteBatch } = await import('/src/services/map/core/canvas/canvasSpriteBatch.ts');
        const { getItemIconUrl } = await import('/src/services/assets/resource.ts');
        const results = [];
        for (const ratio of [1, 1.5, 2, 3]) {
            const output = document.createElement('canvas'); output.width = 128 * ratio; output.height = 96 * ratio;
            const batch = CanvasSpriteBatch.create(output, () => {});
            if (!batch) throw new Error('WebGL2 is required for the browser correctness gate.');
            const image = document.createElement('canvas'); image.width = image.height = 24 * ratio;
            const ctx = image.getContext('2d'); ctx.fillStyle = 'rgba(255,0,0,0.7)'; ctx.fillRect(0, 0, image.width, image.height);
            ctx.fillStyle = 'blue'; ctx.fillRect(0, 0, image.width / 2, image.height / 2);
            const sprite = { canvas: image, x: 0, y: 0, width: 24, height: 24 }, a = {}, b = {};
            try {
                batch.begin(output.width, output.height, ratio, 2);
                batch.add(a, sprite, 4, 5, 1); batch.add(b, sprite, 60, 40, 1); batch.end();
                const descriptors = ['width', 'height'].map(key => [key, Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, key)]);
                let resizes = 0;
                for (const [key, descriptor] of descriptors) Object.defineProperty(batch.source, key, {
                    configurable: true, get() { return descriptor.get.call(this); }, set(value) { resizes++; descriptor.set.call(this, value); },
                });
                batch.release(a);
                batch.begin(output.width, output.height, ratio, 0, { x: 0, y: 0, width: 32.25, height: 32.25 }); batch.end();
                const partial = batch.readPixels(0, 0, output.width, output.height);
                const presentedPixels = batch.stats.presentedPixels;
                batch.begin(output.width, output.height, ratio, 1); batch.add(b, sprite, 60, 40, 1); batch.end();
                const full = batch.readPixels(0, 0, output.width, output.height);
                const blue = batch.readPixels(Math.round(64 * ratio), Math.round(44 * ratio), 1, 1);
                results.push({ ratio, equal: partial.every((value, i) => value === full[i]), resizes, presentedPixels, blue: [...blue] });
                // The crop cuts through an unchanged icon with a fractional
                // anchor. Repainting it must preserve the full-frame UVs.
                const repaint = clip => {
                    batch.begin(output.width, output.height, ratio, 1, clip);
                    batch.add(b, sprite, 65.31, 42.73, 0.85); batch.end();
                    return batch.readPixels(0, 0, output.width, output.height);
                };
                const reference = repaint();
                const cropped = repaint({ x: 71.4, y: 47.5, width: 31, height: 16 });
                results.push({ fractional: ratio, equal: reference.every((value, i) => value === cropped[i]) });
            } finally { batch.dispose(); }
        }
        // A zoomed-out browser may allocate a smaller drawing buffer than the canvas requests.
        // Exercise both axes and a dirty update crossing the scratch-buffer edges.
        {
            const output = document.createElement('canvas'); output.width = 248; output.height = 168;
            const batch = CanvasSpriteBatch.create(output, () => {});
            try {
                for (const [axis, limit] of [['width', 96], ['height', 70]]) {
                    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis);
                    Object.defineProperty(batch.source, axis, {
                        get() { return descriptor.get.call(this); },
                        set(value) { descriptor.set.call(this, Math.min(limit, value)); },
                    });
                }
                const canvas = document.createElement('canvas'); canvas.width = canvas.height = 24;
                const ink = canvas.getContext('2d'); ink.fillStyle = 'white'; ink.fillRect(0, 0, 24, 24);
                const sprite = { canvas, x: 0, y: 0, width: 12, height: 12 }, key = {};
                for (const [x, y, dirty] of [[43, 30, undefined], [89, 62, { x: 43, y: 30, width: 58, height: 44 }]]) {
                    batch.begin(output.width, output.height, 2, 1, dirty);
                    batch.add(key, sprite, x, y, 1); batch.end();
                    const pixels = batch.readPixels(0, 0, output.width, output.height);
                    for (let row = 0; row < output.height; row++) for (let col = 0; col < output.width; col++) {
                        const inside = col >= x * 2 && col < x * 2 + 24 && row >= y * 2 && row < y * 2 + 24;
                        if (pixels[(row * output.width + col) * 4 + 3] !== (inside ? 255 : 0))
                            throw new Error(`Clamped buffer misplaced the marker at ${col}, ${row} (anchor ${x}, ${y})`);
                    }
                }
            } finally { batch.dispose(); }
        }
        const output = document.createElement('canvas'); output.width = output.height = 512;
        const detail = new Image(); detail.src = getItemIconUrl('tp_point'); await detail.decode();
        const batch = CanvasSpriteBatch.create(output, () => {}), keys = [], sprites = [];
        try {
            batch.begin(512, 512, 1, 40);
            for (let i = 0; i < 40; i++) {
                const canvas = document.createElement('canvas'); canvas.width = canvas.height = 240;
                const context = canvas.getContext('2d');
                context.globalAlpha = (i % 3 + 1) / 3; context.drawImage(detail, 0, 0, 240, 240); context.globalAlpha = 1;
                context.font = '19px sans-serif'; context.fillStyle = `rgb(${i * 5},${255 - i * 5},60)`;
                context.shadowColor = 'rgba(0,0,0,0.7)'; context.shadowBlur = 4; context.fillText(`L${i}`, 8, 28);
                const sprite = { canvas, x: 0, y: 0, width: 240, height: 240 }, key = {};
                keys.push(key); sprites.push(sprite); batch.add(key, sprite, i % 2 * 240, Math.floor(i / 2) % 2 * 240, 1);
            }
            batch.end(); const before = batch.stats.atlasBytes;
            for (let i = 0; i < 37; i++) batch.release(keys[i]);
            const paint = () => { batch.begin(512, 512, 1, 3); for (let i = 37; i < 40; i++) batch.add(keys[i], sprites[i], (i - 37) * 100, 100, 1); batch.end(); };
            // Warm presentation/readback before isolating atlas relocation. The
            // first read can differ even when the identical frame is redrawn.
            paint(); batch.readPixels(0, 0, 512, 512);
            paint(); const previous = batch.readPixels(0, 0, 512, 512);
            batch.compact(); paint(); const compacted = batch.readPixels(0, 0, 512, 512);
            let maxAlphaDelta = 0, maxPremultipliedDelta = 0, changed = 0;
            for (let i = 0; i < previous.length; i += 4) {
                const alpha = previous[i + 3], nextAlpha = compacted[i + 3];
                maxAlphaDelta = Math.max(maxAlphaDelta, Math.abs(alpha - nextAlpha));
                let delta = Math.abs(alpha - nextAlpha);
                for (let channel = 0; channel < 3; channel++) {
                    const difference = Math.abs(previous[i + channel] * alpha / 255 - compacted[i + channel] * nextAlpha / 255);
                    maxPremultipliedDelta = Math.max(maxPremultipliedDelta, difference); delta = Math.max(delta, difference);
                }
                if (delta) changed++;
            }
            results.push({ compact: true, before, after: batch.stats.atlasBytes, equal: previous.every((value, i) => value === compacted[i]),
                maxAlphaDelta, maxPremultipliedDelta, changed });
        } finally { batch.dispose(); }
        const shared = document.createElement('canvas');
        shared.width = 40; shared.height = 24;
        const gl = shared.getContext('webgl2', { depth: true, preserveDrawingBuffer: true });
        if (!gl) throw new Error('WebGL2 is required for testing sprite depth.');
        const depthBatch = CanvasSpriteBatch.withDepth(gl);
        try {
            const image = document.createElement('canvas'); image.width = 40; image.height = 24;
            const ctx = image.getContext('2d'); ctx.fillStyle = 'red'; ctx.fillRect(0, 0, 40, 24);
            const sprite = { canvas: image, x: 0, y: 0, width: 40, height: 24 }, key = {};
            const visible = [8, 13, 22].map((covered) => {
                gl.depthMask(true);
                gl.clearDepth(1); gl.clearColor(0, 1, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
                gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, covered, 24);
                gl.clearDepth(0.25); gl.clear(gl.DEPTH_BUFFER_BIT);
                gl.disable(gl.SCISSOR_TEST);
                depthBatch.begin(40, 24, 1, 1);
                depthBatch.add(key, sprite, 0, 0, 1, 0);
                depthBatch.end();
                const pixels = new Uint8Array(40 * 4);
                gl.readPixels(0, 12, 40, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
                return [...pixels].filter((value, i) => i % 4 === 0 && value === 255).length;
            });
            results.push({ depth: visible });
        } finally { depthBatch.dispose(); }
        const L = await import('/node_modules/leaflet/dist/leaflet-src.esm.js');
        const { CanvasMarkerSurface } = await import('/src/services/map/core/canvas/canvasMarkerSurface.ts');
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:-10000px;width:800px;height:600px'; document.body.append(host);
        const map = L.map(host, { crs: L.CRS.Simple, zoomAnimation: false }).setView([0, 0], 2);
        const surface = new CanvasMarkerSurface(map);
        try {
            const gl = surface.batch?.gl;
            if (!gl) throw new Error('WebGL2 is required for context-loss verification.');
            gl.getExtension('WEBGL_lose_context').loseContext();
            await new Promise(done => setTimeout(done, 100));
            results.push({ fallback: surface.getRendererStats().backend === 'canvas2d' });
        } finally { map.remove(); }
        results.push({ removed: host.querySelectorAll('canvas').length === 0 }); host.remove();
        const { SceneIcon, setMarkerState } = await import('/src/services/map/core/canvas/markerModel.ts');
        for (const backend of ['webgl2', 'canvas2d']) {
            const container = document.createElement('div');
            container.style.cssText = 'position:fixed;left:-10000px;width:640px;height:320px';
            document.body.append(container);
            const map = L.map(container, { crs: L.CRS.Simple }).setView([0, 0], 2);
            const surface = new CanvasMarkerSurface(map);
            try {
                if (backend === 'canvas2d') surface.fallback2D('forced Canvas2D test');
                if (surface.getRendererStats().backend !== backend) throw new Error(`Expected ${backend}`);
                const point = (x) => L.point(x, 120);
                const colors = ['#f53324', '#193fe4'];
                const artwork = (color) => {
                    const image = document.createElement('canvas'); image.width = image.height = 50;
                    const ctx = image.getContext('2d'); ctx.fillStyle = color;
                    ctx.beginPath(); ctx.arc(25, 25, 24, 0, 2 * Math.PI); ctx.fill();
                    return image.toDataURL();
                };
                const markers = [180, 212].map((x, i) => {
                    const art = { image: artwork(colors[i]), subImage: '', noFrame: true, tier: '' };
                    const marker = L.marker(map.containerPointToLatLng(point(x)), { icon: new SceneIcon(art, colors[i]) });
                    setMarkerState(marker, { opacity: 0.72 }); surface.place(marker);
                    return marker;
                });
                // Wait on the renderer's own decodes, not a second Image with the same URL.
                const deadline = performance.now() + 2000;
                while (!markers.every(marker => surface.painter.isArtReady(marker.options.icon.art))) {
                    if (performance.now() >= deadline) throw new Error('Occlusion fixture artwork did not load');
                    await new Promise(done => requestAnimationFrame(done));
                }
                surface.flush();
                const at = performance.now(), rect = container.getBoundingClientRect();
                const event = (x) => ({ clientX: rect.left + x, clientY: rect.top + 120, bubbles: true });
                const move = (x) => container.dispatchEvent(new PointerEvent('pointermove', { ...event(x), pointerType: 'mouse' }));
                const pixel = (x) => {
                    const p = point(x).add(surface.viewportOffset).multiplyBy(surface.renderRatio);
                    return [...surface.readPixels(Math.floor(p.x), Math.floor(p.y), 1, 1)];
                };
                const base = pixel(196), untouched = pixel(172);
                move(180); surface.draw(at);
                const first = pixel(196);
                surface.draw(at + 40);
                const middle = pixel(196), during = pixel(172);
                let clicked = false;
                markers[0].once('click', () => { clicked = true; });
                container.dispatchEvent(new MouseEvent('click', event(196)));
                move(130); surface.draw(at + 40);
                const interrupted = pixel(196);
                surface.draw(at + 181);
                results.push({ occlusion: backend, base, first, middle, interrupted, end: pixel(196), untouched, during, clicked });
            } finally { map.remove(); container.remove(); }
        }
        return results;
    });
    for (const result of results) {
        if ('occlusion' in result) {
            const { base, first, middle, interrupted, end, untouched, during, clicked } = result;
            assert.ok(base[2] > base[0] && base[3] > 0, JSON.stringify(result));
            assert.deepEqual(first, base);
            assert.ok(middle[0] > base[0] && middle[2] < base[2], JSON.stringify(result));
            assert.equal(middle[3], base[3]);
            assert.deepEqual(interrupted, middle);
            assert.deepEqual(end, base);
            assert.deepEqual(during, untouched);
            assert.equal(clicked, true);
            continue;
        }
        if ('depth' in result) { assert.deepEqual(result.depth, [32, 27, 18]); continue; }
        if ('fallback' in result) { assert.equal(result.fallback, true); continue; }
        if ('removed' in result) { assert.equal(result.removed, true); continue; }
        assert.equal(result.equal, true, JSON.stringify(result));
        if ('fractional' in result) continue;
        if (result.compact) assert.ok(result.after <= result.before / 2);
        else { assert.equal(result.resizes, 0); assert.deepEqual(result.blue, [0, 0, 255, 255]); }
    }
    console.log(JSON.stringify({ passed: true, results }, null, 2));
} finally { await browser.close(); }
