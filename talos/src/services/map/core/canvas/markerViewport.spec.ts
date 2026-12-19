// @vitest-environment jsdom
import L from 'leaflet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewportMarker } from '@/services/map/core/canvas/markerViewport';
import { SceneIcon, getMarkerState, setMarkerState } from '@/services/map/core/canvas/markerModel';
import { canvasSurface } from '@/services/map/core/canvas/canvasMarkerSurface';
import { MarkerPainter } from '@/services/map/core/canvas/canvasMarkerPaint';

let map: L.Map;
let host: HTMLDivElement;
let removed: boolean;
beforeEach(() => {
  removed = false;
  host = document.createElement('div'); document.body.append(host);
  Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  map = L.map(host, { crs: L.CRS.Simple, zoomAnimation: false }).setView([0, 0], 2);
});
afterEach(() => { if (!removed) map.remove(); host.remove(); vi.restoreAllMocks(); });
const marker = (position: L.LatLngExpression) => new ViewportMarker(position, {
  icon: new SceneIcon({ image: '', subImage: '', tier: '', noFrame: false }, 'point'),
});
const clusterIcon = (count: string, progress?: number) => new SceneIcon({
  image: '', subImage: '', tier: '', noFrame: false, count, progress,
}, count);
const cluster = (position: L.LatLngExpression, count: string, progress?: number) =>
  new ViewportMarker(position, { icon: clusterIcon(count, progress) });
const clickAt = (x: number, y: number, type = 'click') =>
  host.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));

describe('Canvas marker lifecycle', () => {
  it('consumes scheduled frames without cancelling them and coalesces synchronous camera draws', () => {
    const pending = new Map<number, FrameRequestCallback>();
    let sequence = 0;
    const cancel = vi.fn((id: number) => { pending.delete(id); });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      pending.set(++sequence, callback); return sequence;
    });
    vi.stubGlobal('cancelAnimationFrame', cancel);
    try {
      const point = marker([0, 0]).addTo(map);
      expect(pending.size).toBe(1);
      const [id, callback] = [...pending][0];
      pending.delete(id); callback(performance.now());
      expect(cancel).not.toHaveBeenCalled();
      // Initial state reconciliation may schedule the next animation frame.
      expect(pending.size).toBe(1);
      const [nextId, nextCallback] = [...pending][0];
      clock.mockReturnValue(2000);
      pending.delete(nextId); nextCallback(performance.now());
      expect(cancel).not.toHaveBeenCalled();
      expect(pending.size).toBe(0);
      point.setLatLng([1, 1]);
      const queued = sequence;
      expect(pending.size).toBe(1);
      map.fire('move');
      expect(cancel).toHaveBeenCalledExactlyOnceWith(queued);
      expect(pending.size).toBe(0);
    } finally { clock.mockRestore(); vi.unstubAllGlobals(); }
  });
  it.each([1, 1.25, 1.5, 1.75, 2])('uses a 2x backing store at DPR %s without scaling CSS coordinates', ratio => {
    vi.stubGlobal('devicePixelRatio', ratio);
    try {
      marker([0, 0]).addTo(map); map.fire('move');
      const canvas = host.querySelector<HTMLCanvasElement>('.oem-canvas-markers')!;
      expect([canvas.width, canvas.height]).toEqual([1908, 1508]);
      expect([canvas.style.width, canvas.style.height]).toEqual(['954px', '754px']);
      expect(map.latLngToContainerPoint([0, 0])).toEqual(L.point(400, 300));
    } finally { vi.unstubAllGlobals(); }
  });
  it('refreshes physical resolution after a display change without replacing markers', () => {
    let changed: (() => void) | undefined;
    const remove = vi.fn();
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      addEventListener: (_: string, fn: () => void) => { changed = fn; }, removeEventListener: remove,
    })));
    vi.stubGlobal('devicePixelRatio', 1.25);
    try {
      const point = marker([0, 0]).addTo(map);
      map.fire('move');
      const canvas = host.querySelector<HTMLCanvasElement>('.oem-canvas-markers')!;
      expect(canvas.width).toBe(1908);
      expect(canvas.style.width).toBe('954px');
      vi.stubGlobal('devicePixelRatio', 3);
      changed!(); map.fire('move');
      expect(canvas.width).toBe(2862);
      expect(map.hasLayer(point)).toBe(true);
      vi.stubGlobal('devicePixelRatio', 1.5);
      map.fire('move');
      expect(canvas.width).toBe(1908);
      map.remove(); removed = true;
      expect(remove).toHaveBeenCalledTimes(3);
    } finally { vi.unstubAllGlobals(); }
  });
  it('preserves logical members and click ownership while browsing without point nodes', () => {
    const near = marker([0, 0]), far = marker([1000, 1000]), clicked = vi.fn<(event: L.LeafletEvent) => void>();
    far.on('click', clicked);
    const group = L.layerGroup([near, far]).addTo(map);
    expect(map.hasLayer(far)).toBe(true); expect(group.hasLayer(far)).toBe(true);
    expect(far.getElement()).toBeUndefined();
    map.setView([1000, 1000], 2, { animate: false });
    const point = map.latLngToContainerPoint(far.getLatLng());
    host.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: point.x, clientY: point.y - 16 }));
    expect(clicked).toHaveBeenCalledOnce();
    expect(clicked.mock.calls[0][0].target).toBe(far);
    expect(group.getLayers()).toEqual([near, far]);
  });
  it('lets an actual marker beat another marker’s hovered edge allowance', () => {
    const first = marker([0, 0]).addTo(map);
    const second = marker(map.containerPointToLatLng([428, 300])).addTo(map);
    const a = vi.fn(), b = vi.fn(); first.on('click', a); second.on('click', b);
    map.fire('move');
    const at = (type: string, x: number) =>
      host.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 284 }));
    at('pointermove', 400); // Only the first marker; it is lifted over the scene.
    at('pointermove', 414); at('click', 414); // Both are solid, so the lifted marker stays on top.
    at('pointermove', 419); at('click', 419); // First is now only padding; the second is solid.
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
  });
  it('paints and hits unfinished clusters above dimmed completed clusters without stealing solid hits', () => {
    const paint = vi.spyOn(MarkerPainter.prototype, 'sprite');
    try {
      const incomplete = cluster([0, 0], '3', 0).addTo(map);
      const complete = cluster(map.containerPointToLatLng([428, 302]), '8', 1).addTo(map);
      const remaining = vi.fn(), finished = vi.fn();
      incomplete.on('click', remaining); complete.on('click', finished);
      complete.setOpacity(0.35);
      map.fire('move');
      expect(paint.mock.calls.map(([art]) => art.count).slice(-2)).toEqual(['8', '3']);

      clickAt(414, 284); // Both bodies overlap; screen-y alone would prefer the lower completed marker.
      clickAt(419, 286); // Only the completed body is solid at this point.
      expect(remaining).toHaveBeenCalledTimes(1);
      expect(finished).toHaveBeenCalledTimes(1);

      clickAt(428, 286, 'pointermove'); // A hovered completed cluster still has explicit priority.
      clickAt(414, 284);
      expect(finished).toHaveBeenCalledTimes(2);
      host.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }));
      canvasSurface(map).setExpanded(complete, true);
      map.fire('move');
      clickAt(414, 284);
      expect(finished).toHaveBeenCalledTimes(3);
    } finally { paint.mockRestore(); }
  });
  it('reorders an existing cluster as progress changes and shares the same ordering for taps', () => {
    const first = cluster([0, 0], '3', 0.5).addTo(map);
    const second = cluster(map.containerPointToLatLng([400, 302]), '8', 1).addTo(map);
    const a = vi.fn(), b = vi.fn();
    const namedSprites = new WeakMap<object, string>();
    vi.spyOn(MarkerPainter.prototype, 'sprite').mockImplementation(art => {
      const canvas = document.createElement('canvas');
      namedSprites.set(canvas, art.count ?? '');
      return { canvas, x: 0, y: 0, width: 1, height: 1 };
    });
    const context = host.querySelector<HTMLCanvasElement>('.oem-canvas-markers')!.getContext('2d')!;
    const draw = vi.fn<(source: CanvasImageSource) => void>();
    context.drawImage = draw;
    const drawn = () => draw.mock.calls.map(([source]) => namedSprites.get(source)).filter(Boolean);
    first.on('click', a); second.on('click', b);
    map.fire('move');
    expect(drawn()).toEqual(['8', '3']);
    const tap = () => {
      const init = { bubbles: true, clientX: 400, clientY: 285 };
      const press = new MouseEvent('pointerdown', init);
      Object.defineProperty(press, 'pointerType', { value: 'touch' });
      host.dispatchEvent(press);
      host.dispatchEvent(new MouseEvent('click', init));
    };
    tap();
    expect(a).toHaveBeenCalledOnce(); expect(b).not.toHaveBeenCalled();
    first.setIcon(clusterIcon('3', 1));
    second.setIcon(clusterIcon('8', 0.5));
    draw.mockClear();
    map.fire('move');
    expect(drawn()).toEqual(['3', '8']);
    tap();
    expect(a).toHaveBeenCalledOnce(); expect(b).toHaveBeenCalledOnce();
  });
  it.each([undefined, NaN, -1, 1.1])('does not promote a cluster whose progress is %s', progress => {
    const valid = cluster([0, 0], '3', 0).addTo(map);
    const unknown = cluster([0, 0], '8', progress).addTo(map);
    const a = vi.fn(), b = vi.fn();
    valid.on('click', a); unknown.on('click', b);
    map.fire('move');
    clickAt(400, 284);
    expect(a).toHaveBeenCalledOnce(); expect(b).not.toHaveBeenCalled();
  });
  it('keeps arrow-key traversal in its original order, independently of cluster z priority', () => {
    cluster([0, 0], 'complete', 1).addTo(map);
    cluster([0, 0], 'unfinished', 0).addTo(map);
    cluster([0, 0], 'unknown').addTo(map);
    map.fire('move');
    const proxy = host.querySelector<HTMLButtonElement>('.oem-canvas-semantics button')!;
    expect(proxy.getAttribute('aria-label')).toBe('complete');
    proxy.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(proxy.getAttribute('aria-label')).toBe('unfinished');
    proxy.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(proxy.getAttribute('aria-label')).toBe('unknown');
  });
  it('gives touch a little extra reach only when there is one plausible marker', () => {
    const first = marker([0, 0]).addTo(map);
    const second = marker(map.containerPointToLatLng([444, 300])).addTo(map);
    const a = vi.fn(), b = vi.fn(); first.on('click', a); second.on('click', b);
    map.fire('move');
    const tap = (x: number, touch: boolean) => {
      const init = { bubbles: true, clientX: x, clientY: 284 };
      const press = new MouseEvent('pointerdown', init);
      Object.defineProperty(press, 'pointerType', { value: touch ? 'touch' : 'mouse' });
      host.dispatchEvent(press);
      host.dispatchEvent(new MouseEvent('click', init));
    };
    tap(378, false);
    tap(422, true); // The midpoint is only in the extra allowance of both markers.
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
    tap(378, true);
    expect(a).toHaveBeenCalledOnce();
    expect(b).not.toHaveBeenCalled();
  });
  it('keeps the shared keyboard proxy outside the moving pane and activates its logical point', () => {
    const point = marker([0, 0]).addTo(map), clicked = vi.fn();
    point.on('click', clicked);
    const semantic = host.querySelector('.oem-canvas-semantics')!;
    const proxy = semantic.querySelector('button')!;
    expect(semantic.parentElement).toBe(host);
    expect(map.getPane('mapPane')!.contains(semantic)).toBe(false);
    expect(host.querySelector('.oem-canvas-markers')!.parentElement).toBe(map.getPane('markerPane'));
    expect(proxy.tabIndex).toBe(0);
    proxy.click();
    expect(clicked).toHaveBeenCalledOnce();
    point.remove(); expect(proxy.tabIndex).toBe(-1);
    point.addTo(map);
    expect(host.querySelector('.oem-canvas-semantics button')).toBe(proxy);
    expect(proxy.tabIndex).toBe(0);
  });
  it('preserves the keyboard target when another point leaves, then selects a remaining target when it leaves', () => {
    const first = marker([0, 0]).addTo(map), other = marker([1, 1]).addTo(map);
    const firstClick = vi.fn(), otherClick = vi.fn();
    first.on('click', firstClick); other.on('click', otherClick);
    const proxy = host.querySelector<HTMLButtonElement>('.oem-canvas-semantics button')!;
    const unrelated = marker([2, 2]).addTo(map);
    unrelated.remove(); proxy.click();
    expect(firstClick).toHaveBeenCalledOnce();
    expect(otherClick).not.toHaveBeenCalled();
    first.remove(); proxy.click();
    expect(otherClick).toHaveBeenCalledOnce();
    expect(proxy.tabIndex).toBe(0);
  });
  it('adds and removes filter groups without losing members or leaking surfaces', () => {
    const groups = Array.from({ length: 3 }, (_, i) => L.layerGroup([marker([i, i]), marker([1000, 1000])]));
    for (let cycle = 0; cycle < 3; cycle++) {
      for (const group of groups) group.addTo(map);
      expect(host.querySelectorAll('.oem-canvas-markers')).toHaveLength(1);
      for (const group of groups) for (const point of group.getLayers()) expect(map.hasLayer(point)).toBe(true);
      for (const group of groups) group.remove();
      expect(host.querySelectorAll('.oem-canvas-semantics .leaflet-marker-icon')).toHaveLength(0);
    }
  });
  it('keeps popup and tooltip ownership on their authored points', () => {
    const point = marker([0, 0]).addTo(map).bindTooltip('details').bindPopup('popup', { autoPan: false });
    point.openTooltip(); point.openPopup();
    map.setView([1000, 1000], 2, { animate: false });
    expect(point.getTooltip()?.isOpen()).toBe(true); expect(point.isPopupOpen()).toBe(true);
  });
  it('updates a logical position and retains state without an icon element', () => {
    const point = marker([1000, 1000]).addTo(map);
    setMarkerState(point, { checked: true, selected: true, tier: 'B1' });
    point.setLatLng([0, 0]); map.fire('move');
    expect(point.getLatLng()).toEqual(L.latLng(0, 0));
    expect(canvasSurface(map).visualPosition(point)?.equals(point.getLatLng())).toBe(true);
    expect(getMarkerState(point)).toMatchObject({ checked: true, selected: true, tier: 'B1' });
    expect(point.getElement()).toBeUndefined();
  });
  it('updates painter artwork through setIcon without replacing the logical point or creating icon elements', () => {
    const point = marker([0, 0]).addTo(map), identity = L.stamp(point);
    setMarkerState(point, { checked: true, selected: true }); map.fire('move');
    const state = getMarkerState(point);
    const art = { image: '/point.webp', subImage: '/sub.webp', noFrame: true, tier: 'L2', count: '12' };
    const icon = new SceneIcon(art, 'Updated group');
    const createIcon = vi.spyOn(icon, 'createIcon');
    const ready = vi.spyOn(MarkerPainter.prototype, 'isArtReady');
    try {
      expect(point.setIcon(icon)).toBe(point); map.fire('move');
      expect(ready).toHaveBeenCalledWith(art);
      expect(point.getIcon()).toBe(icon); expect(L.stamp(point)).toBe(identity);
      expect(map.hasLayer(point)).toBe(true); expect(getMarkerState(point)).toBe(state);
      expect(getMarkerState(point)).toMatchObject({ checked: true, selected: true });
      expect(createIcon).not.toHaveBeenCalled(); expect(point.getElement()).toBeUndefined();
      expect(host.querySelectorAll('.leaflet-marker-icon')).toHaveLength(0);
      expect(host.querySelector('.oem-canvas-semantics button')?.getAttribute('aria-label')).toBe('Updated group');
    } finally { ready.mockRestore(); createIcon.mockRestore(); }
  });
  it('brings an initially offscreen keyboard target into view without panning on blur', () => {
    const far = marker([1000, 1000]).addTo(map), clicked = vi.fn();
    far.on('click', clicked); map.fire('move');
    const proxy = host.querySelector<HTMLButtonElement>('.oem-canvas-semantics button')!;
    expect(map.getBounds().contains(far.getLatLng())).toBe(false);
    proxy.focus();
    expect(map.getBounds().contains(far.getLatLng())).toBe(true);
    proxy.click(); expect(clicked).toHaveBeenCalledOnce();
    map.setView([0, 0], 2, { animate: false });
    const pan = vi.spyOn(map, 'panTo');
    try {
      proxy.blur();
      expect(pan).not.toHaveBeenCalled();
      expect(map.getBounds().contains(far.getLatLng())).toBe(false);
    } finally { pan.mockRestore(); }
  });
  it('preserves shared proxy focus when the camera moves and cycles to an offscreen point', () => {
    const near = marker([0, 0]), far = marker([1000, 1000]), clicked = vi.fn<(event: L.LeafletEvent) => void>();
    far.on('click', clicked);
    L.layerGroup([near, far]).addTo(map); map.fire('move');
    const proxy = host.querySelector<HTMLButtonElement>('.oem-canvas-semantics button')!;
    proxy.focus(); map.setView([-1000, -1000], 2, { animate: false });
    expect(document.activeElement).toBe(proxy); expect(proxy.isConnected).toBe(true);
    proxy.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowRight' }));
    expect(map.getBounds().contains(far.getLatLng())).toBe(true);
    proxy.click(); expect(clicked).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(proxy);
  });
  it('uses one scene and one semantic proxy for 1200 points, including after reattachment', () => {
    const points = Array.from({ length: 1200 }, () => marker([0, 0]));
    const group = L.layerGroup(points).addTo(map);
    const proxy = host.querySelector('.oem-canvas-semantics button');
    expect(host.querySelectorAll('.oem-canvas-markers')).toHaveLength(1);
    expect(host.querySelectorAll('.oem-canvas-semantics *')).toHaveLength(1);
    expect(host.querySelectorAll('.leaflet-marker-icon')).toHaveLength(0);
    expect(points.every(point => point.getElement() === undefined && map.hasLayer(point))).toBe(true);
    group.remove(); group.addTo(map);
    expect(host.querySelector('.oem-canvas-semantics button')).toBe(proxy);
    expect(host.querySelectorAll('.oem-canvas-semantics *')).toHaveLength(1);
    expect(points.every(point => point.getElement() === undefined && map.hasLayer(point))).toBe(true);
  });
  it('releases the scene and semantic nodes on map destruction', () => {
    marker([0, 0]).addTo(map); map.remove(); removed = true;
    expect(host.querySelector('.oem-canvas-markers')).toBeNull();
    expect(host.querySelector('.oem-canvas-semantics')).toBeNull();
  });
});
