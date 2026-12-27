// @vitest-environment jsdom
import L from 'leaflet';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canvasSurface } from '@/services/map/core/canvas/canvasMarkerSurface';
import { setRegionSwitching } from '@/services/map/regionLifecycle';
import { MarkerPainter } from '@/services/map/core/canvas/canvasMarkerPaint';
import { canvasPadding } from '@/services/map/core/canvas/canvasViewport';
import { ViewportMarker } from '@/services/map/core/canvas/markerViewport';
import { SceneIcon, setMarkerState } from '@/services/map/core/canvas/markerModel';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); });
function fixture() {
  vi.stubGlobal('devicePixelRatio', 2);
  const frames = new Map<number, FrameRequestCallback>(); let sequence = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const frame = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(performance.now())); };
  const host = document.createElement('div'); document.body.append(host);
  Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  const map = L.map(host, { crs: L.CRS.Simple, zoomAnimation: false }).setView([0, 0], 2);
  const point = new ViewportMarker([0, 0], { icon: new SceneIcon({ image: '', subImage: '', tier: '', noFrame: false }, 'point') }).addTo(map);
  map.fire('move');
  const surface = canvasSurface(map), canvas = host.querySelector('canvas')!, clear = vi.fn();
  canvas.getContext('2d')!.clearRect = clear;
  cleanups.push(() => { map.remove(); host.remove(); });
  return { host, map, point, surface, canvas, clear, frame };
}
describe('Retained camera surface', () => {
  it('repaints the trail of an expanding point without redrawing distant points', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const { map, point, surface, canvas, frame } = fixture();
    new ViewportMarker([0, -85], { icon: point.options.icon }).addTo(map);
    frame();
    surface.beginClusterTransition();
    surface.animateFrom(point, L.latLng(0, 25));
    surface.endClusterTransition();
    frame();
    const draw = vi.fn(); canvas.getContext('2d')!.drawImage = draw;
    clock.mockReturnValue(1150); frame();
    expect(draw).toHaveBeenCalledOnce();
    expect(surface.visualPosition(point)!.lng).toBeGreaterThan(0);
    draw.mockClear();
    clock.mockReturnValue(1400); frame();
    expect(draw).toHaveBeenCalledOnce();
    expect(surface.visualPosition(point)!.lng).toBeCloseTo(0);
  });
  it('reuses decoded sprites when a resize leaves the canvas density and geometry unchanged', () => {
    const { clear, frame } = fixture();
    frame(); clear.mockClear();
    window.dispatchEvent(new Event('resize')); frame();
    expect(clear).not.toHaveBeenCalled();
  });
  it('emits one exit per crossing through the padding on both axes, including the companion edge', () => {
    const { map, frame, clear } = fixture();
    const edge = new ViewportMarker(map.containerPointToLatLng([-50, 580]), {
      icon: new SceneIcon({ image: '', subImage: '/satellite.png', tier: '', noFrame: false }, 'paired'),
    }).addTo(map);
    const hide = vi.fn(); edge.on('viewporthide', hide);
    frame(); clear.mockClear();
    map.panBy([17, 0], { animate: false });
    map.panBy([1, 0], { animate: false });
    expect(hide).toHaveBeenCalledOnce();
    map.panBy([-18, 0], { animate: false });
    map.panBy([0, -75], { animate: false });
    expect(hide).toHaveBeenCalledTimes(2);
    expect(clear).not.toHaveBeenCalled();
  });

  it('settles a retained point after a cluster transition without another camera event', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const { point, surface, frame } = fixture();
    frame();
    clock.mockReturnValue(2000); frame();
    // A zoom can retain a point while its previous rendered pose differs from
    // the committed camera. Cluster reconciliation must finish that displacement.
    surface.beginClusterTransition();
    surface.animateFrom(point, L.latLng(0, 30));
    surface.endClusterTransition();
    frame();
    for (let i = 0; i < 30; i++) {
      clock.mockReturnValue(performance.now() + 16); frame();
    }
    expect(surface.visualPosition(point)?.equals(point.getLatLng())).toBe(true);
  });
  it('starts later visible icons before rasterizing an earlier ready point', () => {
    const images: HTMLImageElement[] = [], NativeImage = Image;
    vi.stubGlobal('Image', class extends NativeImage {
      constructor() { super(); images.push(this); }
    });
    const { map, canvas } = fixture();
    new ViewportMarker([0, 2000], { icon: new SceneIcon({ image: '', subImage: '', tier: '', noFrame: false }, 'ready') }).addTo(map);
    new ViewportMarker([0, 2020], { icon: new SceneIcon({
      image: '/later.webp', subImage: '', tier: '', noFrame: false,
    }, 'later') }).addTo(map);
    let observed = false;
    // Observe the output even when the ready point reuses an existing sprite.
    canvas.getContext('2d')!.drawImage = vi.fn(() => {
      observed = true;
      expect(images.some(image => image.getAttribute('src') === '/later.webp' && image.fetchPriority === 'high')).toBe(true);
    });
    map.setView([0, 2000], 2, { animate: false });
    expect(observed).toBe(true);
  });
  it('starts visible admitted artwork before waiting for the batch paint', () => {
    const images: HTMLImageElement[] = [], NativeImage = Image;
    vi.stubGlobal('Image', class extends NativeImage {
      constructor() { super(); images.push(this); }
    });
    const { map } = fixture();
    new ViewportMarker([0, 20], { icon: new SceneIcon({
      image: '/admitted.webp', subImage: '', tier: '', noFrame: false,
    }, 'admitted') }).addTo(map);
    expect(images.some(image => image.getAttribute('src') === '/admitted.webp' && image.fetchPriority === 'high')).toBe(true);
  });
  it('starts offscreen icon requests only when their point enters the retained drawing surface', () => {
    const images: HTMLImageElement[] = [];
    const NativeImage = Image;
    vi.stubGlobal('Image', class extends NativeImage {
      constructor() { super(); images.push(this); }
    });
    const { map } = fixture();
    new ViewportMarker([0, 2000], { icon: new SceneIcon({
      image: '/offscreen.webp', subImage: '/offscreen-sub.webp', tier: '', noFrame: false,
    }, 'offscreen') }).addTo(map);
    map.fire('move');
    const requested = () => images.map(image => image.getAttribute('src'));
    expect(requested()).not.toContain('/offscreen.webp');
    expect(requested()).not.toContain('/offscreen-sub.webp');
    map.setView([0, 2000], 2, { animate: false });
    map.fire('move');
    expect(requested()).toContain('/offscreen.webp');
    expect(requested()).toContain('/offscreen-sub.webp');
  });
  it('does not repaint unchanged explicit state, but still paints changed opacity', () => {
    const { point, map, clear } = fixture();
    setMarkerState(point, { selected: false, checked: false });
    map.fire('move');
    expect(clear).not.toHaveBeenCalled();
    point.setOpacity(0.5);
    map.fire('move');
    expect(clear).toHaveBeenCalled();
  });
  it('reuses small camera moves and repaints after exhausting coverage', () => {
    const { map, canvas, clear } = fixture();
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(800 * 600 * 4 * 1.5);
    map.panBy([12, 7], { animate: false }); expect(clear).not.toHaveBeenCalled();
    map.panBy([180, 0], { animate: false }); expect(clear).toHaveBeenCalled();
  });
  it('preserves point coordinates and click ownership through retained pans', () => {
    const { map, host, point, surface } = fixture(), clicked = vi.fn();
    point.on('click', clicked); map.panBy([15, 8], { animate: false });
    expect(surface.visualPosition(point)?.equals(point.getLatLng())).toBe(true);
    expect(map.hasLayer(point)).toBe(true);
    const p = map.latLngToContainerPoint(point.getLatLng());
    host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: p.x, clientY: p.y - 16 }));
    expect(clicked).toHaveBeenCalledOnce();
  });
  it('routes a canvas context menu event to the exact marker', () => {
    const { map, host, point } = fixture(), opened = vi.fn((event: L.LeafletMouseEvent) => event.originalEvent.preventDefault());
    point.on('contextmenu', opened);
    const p = map.latLngToContainerPoint(point.getLatLng());
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y - 16 });
    host.dispatchEvent(event);
    expect(opened).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
  });
  it('preserves the original click event, modifiers and logical coordinates through FeatureGroup propagation', () => {
    const { map, host, point } = fixture(), clicked = vi.fn<(event: L.LeafletMouseEvent) => void>(), grouped = vi.fn<(event: L.LeafletMouseEvent) => void>();
    point.on('click', clicked); L.featureGroup([point]).addTo(map).on('click', grouped);
    const p = map.latLngToContainerPoint(point.getLatLng());
    const event = new MouseEvent('click', { bubbles: true, cancelable: true,
      clientX: p.x, clientY: p.y - 16, ctrlKey: true, metaKey: true, shiftKey: true, altKey: true });
    host.dispatchEvent(event);
    expect(clicked).toHaveBeenCalledOnce(); expect(grouped).toHaveBeenCalledOnce();
    const emitted = clicked.mock.calls[0][0];
    expect(emitted.originalEvent).toBe(event);
    expect(emitted.latlng).toEqual(point.getLatLng());
    expect(emitted.containerPoint).toEqual(p);
    expect(grouped.mock.calls[0][0].layer).toBe(point);
  });
  it.each([false, true])('honors bubblingMouseEvents=%s for a directly hit point', bubbling => {
    const { map, host, point } = fixture(), clicked = vi.fn(), mapClicked = vi.fn();
    point.options.bubblingMouseEvents = bubbling;
    point.on('click', clicked); map.on('click', mapClicked);
    const p = map.latLngToContainerPoint(point.getLatLng());
    host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: p.x, clientY: p.y - 16 }));
    expect(clicked).toHaveBeenCalledOnce();
    expect(mapClicked).toHaveBeenCalledTimes(bubbling ? 1 : 0);
  });
  it('suppresses a click after a map drag even when its final position matches the pointer press', () => {
    const { map, host, point } = fixture(), clicked = vi.fn();
    point.on('click', clicked);
    const p = map.latLngToContainerPoint(point.getLatLng());
    host.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: p.x, clientY: p.y - 16 }));
    vi.spyOn(map.dragging as L.Handler & { moved(): boolean }, 'moved').mockReturnValue(true);
    host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: p.x, clientY: p.y - 16 }));
    expect(clicked).not.toHaveBeenCalled();
  });
  it('leaves Alt context menus native and preserves the original ordinary context event', () => {
    const { map, host, point } = fixture(), opened = vi.fn<(event: L.LeafletMouseEvent) => void>();
    point.on('contextmenu', opened);
    const p = map.latLngToContainerPoint(point.getLatLng());
    const init = { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y - 16, button: 2 };
    const native = new MouseEvent('contextmenu', { ...init, altKey: true });
    host.dispatchEvent(native);
    expect(opened).not.toHaveBeenCalled(); expect(native.defaultPrevented).toBe(false);
    const ordinary = new MouseEvent('contextmenu', init); host.dispatchEvent(ordinary);
    expect(opened).toHaveBeenCalledOnce();
    expect(opened.mock.calls[0][0].originalEvent).toBe(ordinary);
  });
  it('updates stationary-pointer hover and emits viewport exit only once', () => {
    vi.stubGlobal('PointerEvent', MouseEvent);
    const { map, host, point } = fixture(), leave = vi.fn(), hidden = vi.fn();
    point.on('mouseout', leave); point.on('viewporthide', hidden);
    const p = map.latLngToContainerPoint(point.getLatLng());
    host.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: p.x, clientY: p.y - 16 }));
    map.panBy([24, 0], { animate: false }); expect(leave).toHaveBeenCalledOnce();
    map.panBy([600, 0], { animate: false }); expect(hidden).toHaveBeenCalledOnce();
  });
  it('uses one position sample for a hover frame and fresh coordinates for every click', () => {
    const { map, host, point, frame } = fixture(), click = vi.fn();
    point.on('click', click);
    const p = map.latLngToContainerPoint(point.getLatLng());
    const measure = vi.spyOn(map, 'mouseEventToContainerPoint');
    const send = (type: string, x: number) =>
      host.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: p.y - 16 }));
    send('pointermove', p.x);
    expect(host.style.cursor).toBe('pointer');
    measure.mockClear();
    frame();
    expect(measure).not.toHaveBeenCalled();
    send('click', p.x + 40);
    expect(click).not.toHaveBeenCalled();
    send('click', p.x);
    expect(click).toHaveBeenCalledOnce();
  });
  it('repaints zoom and density changes without changing point identity', () => {
    const { map, point, canvas, clear, frame } = fixture();
    map.setZoom(3); frame(); expect(clear).toHaveBeenCalled(); clear.mockClear();
    vi.stubGlobal('devicePixelRatio', 3); map.fire('move');
    expect(canvas.width).toBe(2862); expect(clear).toHaveBeenCalled(); expect(map.hasLayer(point)).toBe(true);
  });
  it('retires old pixels before a region camera change and paints the complete replacement on commit', () => {
    const { map, point, surface, canvas, clear } = fixture();
    const paint = vi.fn(); canvas.getContext('2d')!.drawImage = paint;
    setRegionSwitching(map, true); map.fire('talos:regionSwitchStart');
    expect(clear).toHaveBeenCalledOnce();
    clear.mockClear(); paint.mockClear();
    map.setView([80, 80], 2, { animate: false });
    expect(clear).not.toHaveBeenCalled(); expect(paint).not.toHaveBeenCalled();
    point.remove();
    const replacement = new ViewportMarker([80, 80], { icon: point.options.icon }).addTo(map);
    map.fire('move'); expect(paint).not.toHaveBeenCalled();
    setRegionSwitching(map, false); map.fire('talos:regionSwitched');
    expect(clear).toHaveBeenCalledOnce(); expect(paint).toHaveBeenCalledOnce();
    expect(surface.visualPosition(replacement)?.equals(replacement.getLatLng())).toBe(true);
    // A failed/superseded transaction may clear the shared flag without a commit event.
    setRegionSwitching(map, true); map.fire('talos:regionSwitchStart');
    setRegionSwitching(map, false); paint.mockClear(); map.fire('move');
    expect(paint).toHaveBeenCalledOnce();
  });
  it('removes an outgoing cluster ghost when the same marker immediately returns', () => {
    const { map, point, surface, canvas } = fixture();
    const paint = vi.fn(); canvas.getContext('2d')!.drawImage = paint;
    surface.beginClusterTransition(); point.remove(); surface.endClusterTransition();
    map.fire('move'); expect(paint).toHaveBeenCalledOnce(); paint.mockClear();
    surface.beginClusterTransition(); point.addTo(map);
    surface.animateFrom(point, point.getLatLng()); surface.endClusterTransition();
    map.fire('move'); expect(paint).toHaveBeenCalledOnce();
    expect(map.hasLayer(point)).toBe(true);
  });
  it('invalidates only users of a decoded image after icon replacement and removal', async () => {
    const images: HTMLImageElement[] = [];
    const NativeImage = Image;
    vi.stubGlobal('Image', class extends NativeImage {
      constructor() { super(); images.push(this); }
    });
    const { map, point } = fixture();
    const art = (image: string) => new SceneIcon({ image, subImage: '', tier: '', noFrame: false }, 'asset point');
    point.setIcon(art('/a.png'));
    const other = new ViewportMarker([0, 0], { icon: art('/b.png') }).addTo(map);
    map.fire('move');
    const ready = async (url: string) => {
      const image = images.find(image => image.getAttribute('src') === url)!;
      image.onload?.call(image, new Event('load'));  await Promise.resolve(); await Promise.resolve();
      map.fire('move');
    };
    const paint = vi.spyOn(MarkerPainter.prototype, 'sprite');
    await ready('/a.png');
    expect(paint.mock.calls.map(([art]) => art.image)).toEqual(['/a.png']);
    await ready('/b.png');
    // A source loads once. Use genuinely pending URLs to exercise late
    // completions, rather than dispatching load twice on an unchanged image.
    point.setIcon(art('/late.png')); map.fire('move');
    point.setIcon(art('/b.png')); map.fire('move'); paint.mockClear();
    await ready('/late.png'); expect(paint).not.toHaveBeenCalled();
    other.setIcon(art('/removed.png')); map.fire('move');
    point.remove(); other.remove(); paint.mockClear();
    await ready('/removed.png'); expect(paint).not.toHaveBeenCalled();
  });
  it('coalesces discrete zoom painting after cluster membership changes while preserving continuous pinch painting', () => {
    const { map, point, surface, clear, frame } = fixture();
    map.once('move', () => {
      expect(clear).not.toHaveBeenCalled();
      expect(surface.visualPosition(point)?.equals(point.getLatLng())).toBe(true);
    });
    map.once('zoomend', () => expect(clear).not.toHaveBeenCalled());
    map.setZoom(3);
    // Leaflet's final viewreset can paint the complete scene before the queued frame.
    frame(); expect(clear).toHaveBeenCalledOnce(); clear.mockClear();
    map.fire('zoomstart'); point.setOpacity(0.5);
    map.fire('move', { pinch: true });
    expect(clear).toHaveBeenCalled();
  });
  it('keeps the bounded backing allocation through a zoom without moving the visual anchor', () => {
    const { map, point, surface, canvas } = fixture();
    const size = [canvas.width, canvas.height];
    map.fire('zoomstart'); map.fire('move');
    expect([canvas.width, canvas.height]).toEqual(size);
    map.setZoom(3); map.fire('zoomend');
    expect([canvas.width, canvas.height]).toEqual(size);
    expect(surface.visualPosition(point)?.equals(point.getLatLng())).toBe(true);
  });
  it('ignores obsolete experiment URL parameters', () => {
    history.replaceState(null, '', '/?canvasMode=baseline&canvasPadding=64');
    const { map, clear } = fixture();
    map.panBy([20, 10], { animate: false }); expect(clear).not.toHaveBeenCalled();
  });
  it.each([[1440, 900], [800, 600], [320, 200], [0, 0]])('caps backing pixels for %s × %s', (width, height) => {
    const padding = canvasPadding(width, height);
    expect(padding).toBeLessThanOrEqual(128);
    expect((width + 2 * padding) * (height + 2 * padding)).toBeLessThanOrEqual(width * height * 1.5);
  });
});
