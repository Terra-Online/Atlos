/* global document, MouseEvent, PointerEvent, requestAnimationFrame */
import L from 'leaflet';
import { CanvasMarkerSurface } from '../../src/services/map/core/canvas/canvasMarkerSurface.ts';
import { SceneIcon, setMarkerSelected, setMarkerState } from '../../src/services/map/core/canvas/markerModel.ts';

// Compare a swept selection and a fading occluder against a fresh render
// at exactly the same animation time. Both must replace transparent pixels.
function checkDenseSelection(surface, map, targets) {
    const icons = targets.map(m => new SceneIcon({ ...m.options.icon.art, noFrame: false }, 'framed'));
    const points = [], edge = [];
    for (let i = 0; i < 8192; ++i) {
        const x = 24 + i % 128 * 4.6, y = 36 + Math.floor(i / 128) * 4.1;
        const point = L.marker(map.containerPointToLatLng([x, y]), { icon: icons[i % 2] });
        surface.place(point);
        points.push(point);
        if (x >= 550 || y >= 250) edge.push(point);
    }
    const at = performance.now() + 1000;
    const pixels = () => surface.readPixels(0, 0, surface.canvas.width, surface.canvas.height);
    const compare = time => {
        surface.draw(time);
        const partial = pixels();
        // Two stacking edits leave the same final order and force a rebuild.
        surface.setExpanded(points[0], true);
        surface.setExpanded(points[0], false);
        surface.draw(time);
        const complete = pixels();
        if (!surface.getRendererStats().direct || !partial.every((v, i) => v === complete[i]))
            throw new Error('Retained marker damage differed from a complete repaint');
        return complete;
    };
    surface.draw(at);
    const base = pixels();
    for (const p of edge) setMarkerSelected(p, true);
    surface.draw(at + 10);
    const pixelsAtSelection = compare(at + 155);
    if (base.every((v, i) => v === pixelsAtSelection[i])) throw new Error('Selection did not change any pixels');
    setMarkerState(points.at(-1), { checked: true });
    surface.draw(at + 320);
    compare(at + 395);
    for (const p of points) surface.remove(p);
    surface.draw(at + 600);
}

// Vite must resolve the same SceneIcon constructor as the actual layer,
// including after a hot update of the model.
export async function checkMarkerScene() {
    const results = [];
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
    let referenceColors;
    for (const backend of ['webgl2', 'canvas2d', 'retained']) {
        const container = document.createElement('div');
        container.style.cssText = 'position:fixed;left:-10000px;width:640px;height:320px';
        document.body.append(container);
        const map = L.map(container, { crs: L.CRS.Simple }).setView([0, 0], 2);
        const surface = new CanvasMarkerSurface(map);
        try {
            if (backend === 'canvas2d') surface.fallback2D('forced Canvas2D test');
            if (surface.getRendererStats().backend !== (backend === 'retained' ? 'webgl2' : backend))
                throw new Error(`Expected ${backend}`);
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
            // The retained shader must match how this browser's ordinary
            // sprite painter handles Canvas2D grayscale and inversion.
            // Keep even the 76 px animation bounds clear of the overlap
            // fixture so its untouched sample stays outside the replay.
            const grayscale = 35, inverted = 95;
            for (const [x, state] of [[grayscale, { offLayer: true }], [inverted, { selected: true }]]) {
                const marker = L.marker(map.containerPointToLatLng(point(x)), { icon: markers[0].options.icon });
                setMarkerState(marker, state);
                surface.place(marker);
            }
            if (backend === 'retained') {
                // Keep the same two hit targets and compare their order
                // against both legacy paths in a denser, cold scene.
                for (let i = 0; i < 160; i++) {
                    const latlng = map.containerPointToLatLng([348 + i % 16 * 12, 60 + Math.floor(i / 16) * 15]);
                    surface.place(L.marker(latlng, { icon: markers[i % 2].options.icon }));
                }
                surface.flush();
            }
            // Wait on the renderer's own decodes, not a second Image with the same URL.
            const deadline = performance.now() + 2000;
            while (!markers.every(marker => surface.painter.isArtReady(marker.options.icon.art))) {
                if (performance.now() >= deadline) throw new Error('Occlusion fixture artwork did not load');
                await new Promise(done => requestAnimationFrame(done));
            }
            surface.flush();
            if (backend === 'retained' && surface.getRendererStats().images !== 2)
                throw new Error('Expected a retained scene with two distinct images');
            const at = performance.now(), rect = container.getBoundingClientRect();
            const event = (x) => ({ clientX: rect.left + x, clientY: rect.top + 120, bubbles: true });
            const move = (x) => container.dispatchEvent(new PointerEvent('pointermove', { ...event(x), pointerType: 'mouse' }));
            const pixel = (x) => {
                const p = point(x).add(surface.viewportOffset).multiplyBy(surface.renderRatio);
                return [...surface.readPixels(Math.floor(p.x), Math.floor(p.y), 1, 1)];
            };
            const filtered = [...pixel(grayscale), ...pixel(inverted)];
            if (backend === 'webgl2') referenceColors = filtered;
            // The sampled centers are opaque. Allow one byte for rounding
            // when the filter runs in the GPU fragment stage.
            if (backend === 'retained' && filtered.some((c, i) => Math.abs(c - referenceColors[i]) > 1))
                throw new Error(`Marker filter mismatch: ${filtered} vs ${referenceColors}`);
            const base = pixel(196), untouched = pixel(172);
            move(180);
            if (!surface.frame) throw new Error('Hover did not schedule a paint');
            surface.draw(at);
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
            if (backend === 'retained') {
                let next = false;
                markers[1].once('click', () => { next = true; });
                container.dispatchEvent(new MouseEvent('click', event(196)));
                if (!next) throw new Error('Released hover still intercepted overlap click');
                map.fire('talos:regionSwitchStart');
                if (pixel(196)[3] !== 0) throw new Error('Region retained stale GPU pixels');
                map.fire('talos:regionSwitched');
                if (!pixel(196)[3]) throw new Error('Region failed to repaint');
                container.dispatchEvent(new PointerEvent('pointerleave'));
                checkDenseSelection(surface, map, markers);
                surface.batch.gl.getExtension('WEBGL_lose_context').loseContext();
                await new Promise(done => setTimeout(done, 100));
                if (surface.getRendererStats().backend !== 'canvas2d' || pixel(196)[2] <= pixel(196)[0])
                    throw new Error('Context loss did not restore marker order');
            }
        } finally { map.remove(); container.remove(); }
    }
    return results;
}
