import L from 'leaflet';
import { isRegionSwitching } from '@/services/map/regionLifecycle';
import { clusterTiming, curves, MarkerMotion, MarkerMotionPool, Motion, ease, visibilityDuration } from '@/services/map/core/canvas/canvasMarkerMotion';
import { MarkerPainter, diamondProgressExtent, markerBodyOffset, progressRadius, type MarkerArt, type Sprite, type AnimatedSprite, type PulseLayers } from '@/services/map/core/canvas/canvasMarkerPaint';
import { BadgeBackdrops, type BadgeBackdropPosition } from './canvasBadgeBackdrops';
import { CanvasClusterPopover, compactClusterBounds } from './canvasClusterPopover';
import { DESKTOP_HIT_PADDING, TOUCH_HIT_PADDING, markerHitDistance } from './canvasMarkerHit';
import { readMarkerStyles } from '@/services/map/core/canvas/canvasMarkerStyle';
import { CanvasSpriteBatch, type PaintRect as Rect } from '@/services/map/core/canvas/canvasSpriteBatch';
import { MarkerImages } from './canvasMarkerImages';
import { MarkerMesh } from './canvasMarkerMesh';
import { MeshShaders } from './canvasMarkerShaders';
import { damageRegions, envelope, intersects } from './canvasDamage';
import { HoverOrder, OcclusionComposite } from './canvasOcclusion';
import { canvasPadding } from '@/services/map/core/canvas/canvasViewport';
import { SceneIcon, getMarkerState, setMarkerState, visualChanged, type SceneMarker as CanvasMarker } from '@/services/map/core/canvas/markerModel';

interface Entry {
  marker: CanvasMarker; art: MarkerArt; motion: MarkerMotion;
  x: number; y: number; base: L.Point; latlng: L.LatLng; order: number; completed: boolean; incompleteCluster: boolean; opacity: number;
  offsetX?: Motion; offsetY?: Motion;
  sprite?: Sprite;
  animatedSprite?: AnimatedSprite;
  pulseLayers?: PulseLayers;
  pulseKeys?: [object, object, object];
  usingPulseLayers?: boolean;
  visible?: boolean;
  onscreen?: boolean;
  expanded?: boolean;
  reveal?: Motion;
  clusterUntil?: number;
  meshIndex?: number;
}
interface Ghost { marker: L.Marker; sprite: Sprite; base: L.Point; target: L.Point; alpha: number; start: number; last?: Rect }
interface Extent { left: number; right: number; top: number; bottom: number }
interface Cohort { members: Entry[]; columns: (Extent | undefined)[] }
interface Camera { scale: number; origin: L.Point }
interface Zoom {
  start: number; zoom: number; center: L.LatLng; sequence: number;
  from: Map<Entry, L.Point> | Camera;
}
const surfaces = new WeakMap<L.Map, CanvasMarkerSurface>();
const CELL = 16;
// Internal output quality floor, independent of the physical display density.
const MIN_CANVAS_RENDER_RATIO = 2;
// Even a small selection can animate dozens of different artworks at once.
const RETAINED_MIN = 24;
// While most icons are decoding, presenting a small first wave with the
// ordinary batch is cheaper than allocating geometry for an entire region.
const FIRST_BATCH = 64;
const bounds = (entry: Entry): Rect => ({ x: entry.x - 38, y: entry.y - 54, width: entry.art.subImage ? 104 : 76, height: 96 });
const inRect = (entry: Entry, rect: Rect) => entry.x + (entry.art.subImage ? 66 : 38) > rect.x
  && entry.x - 38 < rect.x + rect.width && entry.y + 42 > rect.y && entry.y - 54 < rect.y + rect.height;
const baseStack = (entry: Entry) => entry.art.count ? 2 : entry.completed ? 0 : 1;
// Elevate known progress below 100%, including 0%. Opacity and unknown
// progress do not tell us whether a cluster still has items left.
const isIncompleteCluster = ({ count, progress }: MarkerArt) =>
  Boolean(count && progress !== undefined && progress >= 0 && progress < 1);
const comparePosition = (a: Entry, b: Entry) =>
  (a.art.count && b.art.count ? a.base.y - b.base.y : 0) || a.order - b.order;
// Keyboard traversal keeps the same geographic order regardless of progress.
const compareBase = (a: Entry, b: Entry) => baseStack(a) - baseStack(b) || comparePosition(a, b);
const compareEntries = (a: Entry, b: Entry) => Number(!!a.expanded) - Number(!!b.expanded)
  || baseStack(a) - baseStack(b) || Number(a.incompleteCluster) - Number(b.incompleteCluster) || comparePosition(a, b);

export function canvasSurface(map: L.Map): CanvasMarkerSurface {
  let surface = surfaces.get(map);
  if (!surface) { surface = new CanvasMarkerSurface(map); surfaces.set(map, surface); }
  return surface;
}
export const existingCanvasSurface = (map: L.Map): CanvasMarkerSurface | undefined => surfaces.get(map);


/** One paint surface, spatial hit/dirty index, and independent per-point timelines. */
export class CanvasMarkerSurface {
  private entries = new Map<CanvasMarker, Entry>();
  private grid = new Map<string, Entry[]>();
  private indexDirty = false;
  private renderScale = 1;
  private renderOrigin = L.point(0, 0);
  private projectedByGPU = false;
  private ordered: Entry[] = [];
  private reorder = false;
  private dirty: Rect[] = [];
  private full = true;
  private active = new Set<Entry>();
  private selections: Entry[] = [];
  private cohorts = new Map<MarkerMotion, Cohort>();
  private moving = new Set<Entry>();
  private changed = new Set<Entry>();
  private motionPool = new MarkerMotionPool();
  private pendingMotion = new Set<Entry>();
  private ghosts = new Map<L.Marker, Ghost>();
  private artEntries = new Map<string, Set<Entry>>();
  private clusterTransition = false;
  private sequence = 0;
  private frame = 0;
  private disposed = false;
  private trimPending = false;
  private trimTimer?: ReturnType<typeof setTimeout>;
  private viewportOffset = L.point(0, 0);
  private view?: Rect;
  private completedBadges = new Set<Entry>();
  private admissionBounds?: L.LatLngBounds;
  private cachedZoom = NaN;
  private zooming = false;
  private width = 0;
  private height = 0;
  private deviceRatio = window.devicePixelRatio || 1;
  private renderRatio = Math.max(MIN_CANVAS_RENDER_RATIO, this.deviceRatio);
  private resolution?: MediaQueryList;
  private hovered?: Entry;
  private hoverOrder = new HoverOrder<Entry>();
  private occlusion?: OcclusionComposite;
  private occlusionRects: Rect[] = [];
  private paintedFocus?: Entry;
  private reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  private pointer?: PointerEvent;
  private pointerPoint?: L.Point;
  private pressed?: { entry?: Entry; x: number; y: number; touch: boolean };
  private detail?: CanvasClusterPopover;
  private detailTarget?: Entry;
  private detailText = '';
  private detailTimer?: ReturnType<typeof setTimeout>;
  private animation?: Zoom;
  private canvas = document.createElement('canvas');
  private canvasOffset?: L.Point;
  private context?: CanvasRenderingContext2D;
  private batch?: CanvasSpriteBatch;
  private images?: MarkerImages;
  private shaders?: MeshShaders;
  private pendingSwap?: { canvas: HTMLCanvasElement; batch: CanvasSpriteBatch };
  private backendReason?: string;
  private semantic = document.createElement('div');
  private proxy = document.createElement('button');
  private focused?: Entry;
  private painter: MarkerPainter;
  private backdrops?: BadgeBackdrops;

  constructor(private map: L.Map) {
    this.batch = CanvasSpriteBatch.create(this.canvas, () => this.fallback2D('graphics context lost'));
    if (!this.batch) {
      this.backendReason = 'WebGL2 unavailable or initialization failed';
      this.canvas = document.createElement('canvas'); this.context = this.canvas.getContext('2d')!;
    }
    this.canvas.className = 'oem-canvas-markers';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.canvas.style.cssText = 'position:absolute;pointer-events:none;z-index:1;';
    // A single keyboard proxy is independent of the number of logical points.
    this.semantic.className = 'oem-canvas-semantics';
    this.semantic.style.cssText = 'position:absolute;left:-10000px;top:-10000px;width:1px;height:1px;overflow:hidden;clip-path:inset(100%);contain:strict;pointer-events:none;';
    this.proxy.type = 'button'; this.proxy.tabIndex = -1;
    this.proxy.setAttribute('aria-label', 'Map markers');
    this.semantic.append(this.proxy);
    const pane = map.getPane('markerPane')!;
    pane.append(this.canvas);
    this.backdrops = BadgeBackdrops.create(pane);
    map.getContainer().append(this.semantic);
    // Both the viewport and cached artwork retain at least Retina-density pixels.
    // Integer sprite density also avoids fractional texture-bound rounding.
    this.painter = new MarkerPainter(Math.ceil(this.renderRatio), url => {
      if (this.batch?.mesh && (url === this.painter.hoverDecoration || url === this.painter.selectedDecoration)) {
        this.batch.mesh.invalidate('companion');
        this.full = true; this.request();
        return;
      }
      const affected = url === this.painter.hoverDecoration || url === this.painter.selectedDecoration
        ? this.entries.values() : this.artEntries.get(url)?.values();
      if (this.batch?.mesh && affected) {
        let companion = false;
        for (const entry of affected) {
          this.batch.mesh.loaded(entry);
          if (entry.art.subImage === url) companion = true;
        }
        if (companion) this.batch.mesh.invalidate('companion');
        this.full = true; this.request();
        return;
      }
      if (affected) for (const entry of affected) {
        if (entry.art.image === url || entry.art.subImage === url || entry.art.subImage
          && (url === this.painter.hoverDecoration || url === this.painter.selectedDecoration)) this.invalidate(entry);
      }
    }, this.batch ? () => this.fallback2D('image does not allow GPU texture access') : undefined);
    this.readOfficialStyles();
    const container = map.getContainer();
    container.addEventListener('pointermove', this.pointerMove, true);
    container.addEventListener('pointerleave', this.pointerLeave);
    container.addEventListener('pointercancel', this.pointerLeave);
    container.addEventListener('pointerdown', this.pointerDown, true);
    container.addEventListener('click', this.click, true);
    container.addEventListener('dblclick', this.doubleClick, true);
    container.addEventListener('contextmenu', this.contextMenu, true);
    this.semantic.addEventListener('focusin', this.focus);
    this.proxy.addEventListener('keydown', this.keyDown);
    this.proxy.addEventListener('click', this.proxyClick);
    this.semantic.addEventListener('focusout', this.focus);
    document.fonts?.addEventListener('loadingdone', this.fontsLoaded);
    this.watchResolution();
    window.addEventListener('resize', this.displayChanged);
    map.on('move resize viewreset', this.move);
    map.on('zoomstart', this.zoomStart);
    map.on('zoomanim', this.zoom);
    map.on('zoomend', this.zoomEnd);
    map.on('unload', this.dispose);
    map.on('talos:regionSwitchStart', this.retireRegion);
    map.on('talos:regionSwitched', this.commitRegion);
    map.on('moveend', this.queueTrim);
    map.on('movestart', this.cancelTrim);
  }
  place(marker: CanvasMarker, point?: L.Point): void {
    this.dropMesh();
    const icon = marker.options.icon;
    if (!(icon instanceof SceneIcon)) throw new TypeError('Canvas markers require a SceneIcon artwork descriptor');
    let entry = this.entries.get(marker);
    if (!entry) {
      entry = { marker, art: icon.art, motion: this.motionPool.initial,
        x: NaN, y: NaN, base: this.map.project(marker.getLatLng(), 0), latlng: marker.getLatLng(),
        order: this.sequence++, completed: false, incompleteCluster: isIncompleteCluster(icon.art), opacity: 1 };
      this.entries.set(marker, entry); this.indexArt(entry);
      // Resolve the scene and its entry once per admission, not twice for
      // every point crossed by a lasso edge.
      const admitted = entry;
      marker[visualChanged] = selectionOnly => {
        if (selectionOnly && this.batch?.mesh) this.selections.push(admitted);
        else this.changed.add(admitted);
        this.request();
      };
      this.reorder = true; this.indexDirty = true;
      // Leaflet has already admitted the filtered representative. Start visible
      // artwork during that batch, overlapping its remaining registration work.
      if ((this.admissionBounds ??= this.map.getBounds()).contains(entry.latlng)) {
        this.painter.preload(entry.art.image, 'high'); this.painter.preload(entry.art.subImage, 'high');
      }
      if (!this.focused) {
        this.refreshProxy();
        if (this.keyboardTarget()) this.showDetail(this.focused);
      }
    }
    this.changed.add(entry);
    if (entry.latlng !== marker.getLatLng()) {
      entry.latlng = marker.getLatLng(); entry.base = this.map.project(entry.latlng, 0);
      this.indexDirty = true;
    }
    if (point) {
      (marker as unknown as { _zIndex: number })._zIndex = point.y + (marker.options.zIndexOffset ?? 0);
      if (!this.animation) {
        const reference = this.map.latLngToLayerPoint(entry.latlng);
        const duration = 0;
        const now = performance.now();
        if (point.x !== reference.x || entry.offsetX) (entry.offsetX ??= new Motion(0)).to(point.x - reference.x, now, duration, [0, 0, 0.25, 1]);
        if (point.y !== reference.y || entry.offsetY) (entry.offsetY ??= new Motion(0)).to(point.y - reference.y, now, duration, [0, 0, 0.25, 1]);
        if (entry.offsetX?.active(now) || entry.offsetY?.active(now)) { this.active.add(entry); this.moving.add(entry); }
      }
    }
    this.full = true; this.request();
    if (this.focused === entry) this.refreshProxy();
    if (this.detailTarget === entry) this.showDetail(entry);
  }
  setExpanded(marker: CanvasMarker, expanded: boolean): void {
    const entry = this.entries.get(marker);
    if (!entry || !!entry.expanded === expanded) return;
    entry.expanded = expanded;
    if (entry.visible) this.dirty.push(bounds(entry));
    this.reorder = true; this.request();
  }
  private readOfficialStyles(loadFonts = true): void {
    readMarkerStyles(this.painter, this.map.getPane('markerPane')!);
    if (loadFonts && document.fonts) void Promise.all([
      document.fonts.load(this.painter.font, '0123456789BL'),
      document.fonts.load(this.painter.countFont, '0123456789'),
    ]).then(this.fontsLoaded, () => {});
  }
  private watchResolution(): void {
    this.resolution?.removeEventListener('change', this.displayChanged);
    this.resolution = window.matchMedia?.(`(resolution: ${this.deviceRatio}dppx)`);
    this.resolution?.addEventListener('change', this.displayChanged);
  }
  private displayChanged = (): void => {
    if (this.disposed) return;
    const device = window.devicePixelRatio || 1;
    // Leaflet publishes size changes. Only a sampling-density change requires
    // rerasterizing artwork; browser zoom can also stay below the 2x floor.
    if (device === this.deviceRatio) return;
    this.deviceRatio = device;
    this.watchResolution();
    const ratio = Math.max(MIN_CANVAS_RENDER_RATIO, device);
    if (ratio === this.renderRatio) return;
    this.renderRatio = ratio;
    if (Math.ceil(ratio) !== this.painter.ratio) {
      this.dropMesh();
      this.painter.setRatio(Math.ceil(ratio));
      for (const entry of this.entries.values()) this.invalidate(entry);
    }
    this.full = true; this.request();
  };
  remove(marker: CanvasMarker, disposeEmpty = true): void {
    const entry = this.entries.get(marker);
    if (!entry) return;
    marker[visualChanged] = undefined;
    this.project(entry);
    this.dropMesh();
    this.releaseEntry(entry);
    this.completedBadges.delete(entry);
    this.backdrops?.remove(entry);
    if (this.clusterTransition && entry.visible) {
      const now = performance.now();
      const sprite = entry.sprite ?? (entry.motion.paintActive(now) ? this.painter.snapshot(entry.art, entry.motion, now)
        : this.painter.sprite(entry.art, entry.motion, now));
      const base = this.map.project(this.visualPosition(marker) ?? entry.latlng, 0);
      const previous = this.ghosts.get(marker);
      if (previous) this.batch?.release(previous);
      this.ghosts.set(marker, { marker, sprite, base, target: base, alpha: entry.opacity * entry.motion.opacity(now), start: NaN });
    }
    if (this.hovered === entry) this.setHovered(undefined);
    this.dirty.push(bounds(entry)); this.unindexArt(entry); this.entries.delete(marker);
    this.active.delete(entry); this.moving.delete(entry); this.changed.delete(entry); this.pendingMotion.delete(entry); this.reorder = true; this.full = true; this.indexDirty = true;
    // Keep the instance through an atomic cluster replacement (including an empty intermediate set).
    // unload owns final disposal; empty filter sets also reuse decoded assets on their next update.
    void disposeEmpty;
    if (this.focused === entry) {
      this.focused = undefined; this.refreshProxy();
      if (this.keyboardTarget()) this.showDetail(this.focused);
    }
    if (this.detailTarget === entry) this.showDetail();
    this.request();
  }
  visualPosition(marker: L.Marker): L.LatLng | undefined {
    const entry = this.entries.get(marker);
    if (entry) this.project(entry);
    // Discrete zooms commit all cluster groups before painting. Their transition
    // origins still belong to the previously rendered camera coordinate space.
    if (entry && Number.isFinite(entry.x) && !this.animation && this.cachedZoom !== this.map.getZoom()) {
      return this.map.unproject(L.point(entry.x, entry.y).add(this.renderOrigin).divideBy(this.renderScale), 0);
    }
    return entry && (Number.isFinite(entry.x) ? this.map.containerPointToLatLng(L.point(entry.x, entry.y).subtract(this.viewportOffset)) : entry.latlng);
  }
  beginClusterTransition(): void { this.dropMesh(); this.clusterTransition = true; }
  endClusterTransition(): void { this.clusterTransition = false; this.full = true; this.request(); }
  animateFrom(marker: L.Marker, origin: L.LatLng, introducing = false): void {
    const entry = this.entries.get(marker);
    if (!entry) return;
    if (!introducing && !this.ghosts.has(marker) && origin.equals(entry.latlng)) return;
    this.dropMesh();
    const start = this.map.latLngToContainerPoint(origin), target = this.map.latLngToContainerPoint(entry.latlng);
    (entry.offsetX ??= new Motion(0)).jump(start.x - target.x); (entry.offsetY ??= new Motion(0)).jump(start.y - target.y);
    this.moving.add(entry);
    // Retained points can keep the same artwork and state, so read() may not
    // invalidate them. Their displacement still needs frames through completion.
    this.active.add(entry);
    entry.clusterUntil = Infinity;
    const same = this.ghosts.get(marker);
    if (same) { this.batch?.release(same); this.ghosts.delete(marker); }
    else if (introducing) entry.reveal = new Motion(0);
    this.pendingMotion.add(entry); this.changed.add(entry); this.full = true;
  }
  animateRemovedTo(marker: L.Marker, target: L.LatLng): void {
    const ghost = this.ghosts.get(marker);
    if (ghost) ghost.target = this.map.project(target, 0);
  }
  private read(entry: Entry, now: number): void {
    const icon = entry.marker.options.icon;
    if (!(icon instanceof SceneIcon)) return;
    const state = getMarkerState(entry.marker);
    if (entry.clusterUntil && state.appearing) setMarkerState(entry.marker, { appearing: false });
    if (entry.clusterUntil && now >= entry.clusterUntil) entry.clusterUntil = undefined;
    const art = icon.art, tier = state.tier || art.tier, hadCount = Boolean(entry.art.count);
    const urlsChanged = art.image !== entry.art.image || art.subImage !== entry.art.subImage;
    const artChanged = urlsChanged || art.noFrame !== entry.art.noFrame || tier !== entry.art.tier
      || art.count !== entry.art.count || art.progress !== entry.art.progress || art.progressShape !== entry.art.progressShape;
    if (artChanged) {
      if (urlsChanged) this.unindexArt(entry);
      entry.art = tier === art.tier ? art : { ...art, tier };
      if (urlsChanged) this.indexArt(entry);
    }
    const incompleteCluster = isIncompleteCluster(entry.art);
    const stackChanged = entry.completed !== state.completed || hadCount !== Boolean(entry.art.count)
      || entry.incompleteCluster !== incompleteCluster;
    if (stackChanged) {
      entry.completed = state.completed;
      entry.incompleteCluster = incompleteCluster;
      this.reorder = true;
    }
    if (artChanged || stackChanged) {
      if (entry.completed && entry.art.count && entry.art.progress === 1) this.completedBadges.add(entry);
      else this.completedBadges.delete(entry);
    }
    const opacity = state.opacity;
    const focused = this.focused === entry && this.proxy === this.proxy.ownerDocument.activeElement;
    const flags = +state.selected | (+state.checked << 1) | (+state.offLayer << 2)
      | (+(this.hovered === entry || state.hover) << 3) | (+(focused || state.focus) << 4) | (+state.pulsing << 5)
      | (+(state.appearing && !entry.clusterUntil) << 6) | (+state.disappearing << 7);
    const motion = this.motionPool.transition(entry.motion, flags, now, entry.art.noFrame, !!entry.art.count, !!entry.art.subImage);
    if (!artChanged && !stackChanged && motion === entry.motion && opacity === entry.opacity) return;
    entry.motion = motion; entry.opacity = opacity;
    if (artChanged || stackChanged) this.dropMesh();
    this.transition(entry, now);
  }
  private transition(entry: Entry, now: number): void {
    const motion = entry.motion, state = motion.state!;
    const mesh = this.batch?.mesh;
    if (mesh) {
      mesh.change(entry, now);
      if (motion.active(now) && !state.appearing && !state.disappearing && !state.pulsing) {
        // A lasso can animate thousands of independent images on the same
        // clock. Track their world envelope once, not one rect per frame.
        const { x, y } = entry.base;
        let group = this.cohorts.get(motion);
        if (!group) {
          group = { members: [], columns: [] };
          this.cohorts.set(motion, group);
        }
        // Only densely occluded scenes can amortize another color pass.
        // Binning is a heuristic. Extents retain exact world coordinates.
        const i = mesh.clipped ? Math.max(0, Math.min(15, Math.floor((x * this.renderScale - this.renderOrigin.x) * 16 / this.width))) : 0;
        const column = group.columns[i];
        if (column) {
          column.left = Math.min(column.left, x); column.right = Math.max(column.right, x);
          column.top = Math.min(column.top, y); column.bottom = Math.max(column.bottom, y);
        } else {
          group.columns[i] = { left: x, right: x, top: y, bottom: y };
        }
        group.members.push(entry);
        entry.sprite = entry.animatedSprite = entry.pulseLayers = undefined;
        this.active.delete(entry);
        return;
      }
    }
    this.invalidate(entry);
  }
  private dropMesh(): void {
    if (!this.batch?.mesh) return;
    for (const [motion, group] of this.cohorts) {
      for (const entry of group.members) if (entry.motion === motion) this.active.add(entry);
    }
    this.cohorts.clear();
    this.batch.dropMesh();
    this.full = true;
  }
  private advanceCohorts(view: Rect, now: number): boolean {
    let active = false;
    if (!this.cohorts.size) return false;
    const columns: (Rect | undefined)[] | undefined = this.batch?.mesh?.clipped ? [] : undefined;
    for (const [motion, group] of this.cohorts) {
      const advancing = motion.active(now);
      for (let i = 0; i < group.columns.length; i++) {
        const part = group.columns[i];
        if (!part) continue;
        const rect = { x: part.left * this.renderScale - this.renderOrigin.x - 38,
          y: part.top * this.renderScale - this.renderOrigin.y - 54,
          width: (part.right - part.left) * this.renderScale + 104,
          height: (part.bottom - part.top) * this.renderScale + 96 };
        if (advancing && intersects(rect, view)) active = true;
        if (this.full) continue;
        if (!columns) this.dirty.push(rect);
        else columns[i] = columns[i] ? envelope(columns[i]!, rect) : rect;
      }
      if (!advancing) {
        // Rejoin the stable material only if this transition wasn't interrupted.
        for (const entry of group.members) if (entry.motion === motion) this.batch?.mesh?.change(entry, now);
        this.cohorts.delete(motion);
      }
    }
    if (columns) for (const column of columns) if (column) this.dirty.push(column);
    return active;
  }
  private indexArt(entry: Entry): void {
    for (const url of [entry.art.image, entry.art.subImage]) {
      if (!url) continue;
      let entries = this.artEntries.get(url);
      if (!entries) this.artEntries.set(url, entries = new Set());
      entries.add(entry);
    }
  }
  private unindexArt(entry: Entry): void {
    for (const url of [entry.art.image, entry.art.subImage]) {
      const entries = this.artEntries.get(url);
      if (!entries) continue;
      entries.delete(entry);
      if (!entries.size) this.artEntries.delete(url);
    }
  }
  private invalidate(entry: Entry): void {
    entry.sprite = undefined;
    entry.animatedSprite = undefined;
    entry.pulseLayers = undefined;
    this.active.add(entry); this.request();
  }
  private pulseParts(entry: Entry, now: number, alpha: number): PulseLayers | undefined {
    // Group opacity cannot be applied to overlapping layers independently.
    // Preserve the original single-sprite path during fades and geometry changes.
    return alpha === 1 && entry.motion.pulseOnly(now)
      ? entry.pulseLayers ??= this.painter.pulseLayers(entry.art, entry.motion, now) : undefined;
  }
  private releasePulse(entry: Entry): void {
    if (entry.pulseKeys) for (const key of entry.pulseKeys) this.batch?.release(key);
    entry.usingPulseLayers = false;
  }
  private releaseEntry(entry: Entry): void {
    this.batch?.release(entry); this.releasePulse(entry);
  }
  private request(): void {
    if (!this.frame && !this.disposed) this.frame = requestAnimationFrame(this.drawFrame);
  }
  private drawFrame = (now: number): void => {
    // The browser already consumed this request. Only an external synchronous
    // draw (for example a camera move) needs to cancel a still-pending frame.
    this.frame = 0;
    this.draw(now);
  };
  private fallback2D(reason: string): void {
    if (!this.batch || this.disposed) return;
    this.dropMesh();
    this.releaseImages();
    this.shaders?.dispose(); this.shaders = undefined;
    if (this.projectedByGPU) {
      for (const entry of this.ordered) this.project(entry);
      this.projectedByGPU = false;
    }
    this.backendReason = reason;
    this.pendingSwap = { canvas: this.canvas, batch: this.batch };
    this.batch = undefined;
    this.canvas = this.canvas.cloneNode(false) as HTMLCanvasElement;
    this.canvasOffset = undefined;
    this.context = this.canvas.getContext('2d')!;
    this.full = true; this.request();
  }
  /** Let the latest input or camera sample consume a queued animation paint. */
  deferFrame(): void {
    if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; this.request(); }
  }
  /** Finish a batched input preview in its current animation frame. */
  flush(): void { this.draw(performance.now()); }
  getRendererStats() {
    return this.batch?.stats ?? { backend: 'canvas2d', reason: this.backendReason, instances: this.ordered.filter(entry => entry.visible).length };
  }
  readPixels(x: number, y: number, width: number, height: number): Uint8ClampedArray {
    return this.batch ? this.batch.readPixels(x, y, width, height) : this.context!.getImageData(x, y, width, height).data;
  }
  private rebuildIndex(): void {
    this.grid.clear();
    for (const entry of this.ordered) {
      const key = `${Math.floor(entry.base.x / CELL)}:${Math.floor(entry.base.y / CELL)}`;
      let cell = this.grid.get(key);
      if (!cell) this.grid.set(key, cell = []);
      cell.push(entry);
    }
    this.indexDirty = false;
  }
  private cells(rect: Rect, visit: (key: string) => void): void {
    for (let x = Math.floor(rect.x / CELL); x <= Math.floor((rect.x + rect.width) / CELL); x++)
      for (let y = Math.floor(rect.y / CELL); y <= Math.floor((rect.y + rect.height) / CELL); y++) visit(`${x}:${y}`);
  }
  private query(rect: Rect): Entry[] {
    const found: Entry[] = [];
    // The index lives in map coordinates, so a camera change does not rebuild 10k entries.
    this.cells({ x: (rect.x - 66 + this.renderOrigin.x) / this.renderScale,
      y: (rect.y - 42 + this.renderOrigin.y) / this.renderScale,
      width: (rect.width + 104) / this.renderScale, height: (rect.height + 96) / this.renderScale },
    key => {
      const entries = this.grid.get(key);
      if (entries) for (const entry of entries) {
        this.project(entry);
        if (entry.visible && inRect(entry, rect) && !this.moving.has(entry)) found.push(entry);
      }
    });
    // A point moving out of a cluster may temporarily be outside its final spatial cell.
    for (const entry of this.moving) if (entry.visible && inRect(entry, rect)) found.push(entry);
    return found;
  }
  private project(entry: Entry): void {
    if (!this.projectedByGPU) return;
    entry.x = entry.base.x * this.renderScale - this.renderOrigin.x;
    entry.y = entry.base.y * this.renderScale - this.renderOrigin.y;
    entry.visible = entry.x + (entry.art.subImage ? 66 : 38) > 0 && entry.x - 38 < this.width
      && entry.y + 40 > 0 && entry.y - 54 < this.height;
  }
  private crossViewport = (i: number, inside: boolean): void => {
    const entry = this.ordered[i];
    entry.onscreen = inside;
    if (!inside) entry.marker.fire('viewporthide');
  };
  private updateMembership(entry: Entry, view: Rect): void {
    const inside = inRect(entry, view);
    if (inside === entry.onscreen && (!inside || entry.sprite)) return;
    if (inside) {
      entry.onscreen = true;
      // Start all visible requests before painting the first ready sprite.
      if (!this.painter.isArtReady(entry.art)) {
        this.painter.preload(entry.art.image, 'high'); this.painter.preload(entry.art.subImage, 'high');
      }
    } else if (entry.onscreen) {
      entry.onscreen = false;
      entry.marker.fire('viewporthide');
    }
  }
  private updatePan(previous: Rect, view: Rect): void {
    // Inside the pan buffer the projection is fixed. Only centers swept by
    // an edge (including icon overhangs) can enter or leave the viewport.
    const dx = Math.abs(view.x - previous.x), dy = Math.abs(view.y - previous.y);
    if (!dx && !dy) return;
    const left = Math.min(view.x, previous.x), top = Math.min(view.y, previous.y);
    const visit = (x: number, y: number, width: number, height: number) => {
      this.cells({ x: (x + this.renderOrigin.x) / this.renderScale, y: (y + this.renderOrigin.y) / this.renderScale,
        width: width / this.renderScale, height: height / this.renderScale }, key => {
        const entries = this.grid.get(key);
        if (!entries) return;
        for (const entry of entries) {
          if (entry.x >= x && entry.x <= x + width && entry.y >= y && entry.y <= y + height) this.updateMembership(entry, view);
        }
      });
    };
    if (dx) {
      visit(left - 66, top - 42, dx + 28, view.height + dy + 96);
      visit(left + view.width + 38, top - 42, dx, view.height + dy + 96);
    }
    if (dy) {
      visit(left - 66, top - 42, view.width + dx + 104, dy);
      visit(left - 66, top + view.height + 54, view.width + dx + 104, dy);
    }
  }
  private updateVisibility(entry: Entry, view: Rect): void {
    const visible = entry.x + (entry.art.subImage ? 66 : 38) > 0 && entry.x - 38 < this.width
      && entry.y + 40 > 0 && entry.y - 54 < this.height;
    if (entry.visible && !visible) this.releaseEntry(entry);
    entry.visible = visible;
    this.updateMembership(entry, view);
  }
  /**
   * All categories share one Canvas. Draw promoted targets after the ordinary
   * markers without sorting the entire world for each pointer or focus move.
   * Non-interactive transition ghosts sit underneath the expanded/live targets.
   */
  private *paintOrder(candidates: Entry[], hovered: Entry | undefined): IterableIterator<Entry | Ghost> {
    const focused = this.keyboardTarget();
    let paintFocus = false, paintHover = false, pendingGhosts = true;
    for (const entry of candidates) {
      if (entry === hovered) { paintHover = true; continue; }
      if (entry === focused) { paintFocus = true; continue; }
      if (pendingGhosts && entry.expanded) {
        yield* this.ghosts.values(); pendingGhosts = false;
      }
      yield entry;
    }
    if (pendingGhosts) yield* this.ghosts.values();
    if (paintFocus && focused) yield focused;
    if (paintHover && hovered) yield hovered;
  }
  private ghostPose(ghost: Ghost, now: number, origin: L.Point, scale: number) {
    const progress = ease((now - ghost.start) / clusterTiming.move, curves.presto);
    return { x: (ghost.base.x + (ghost.target.x - ghost.base.x) * progress) * scale - origin.x,
      y: (ghost.base.y + (ghost.target.y - ghost.base.y) * progress) * scale - origin.y, alpha: ghost.alpha * (1 - progress) };
  }
  private restoreOrder(): void {
    const ratio = this.renderRatio;
    for (const { x, y, width, height } of this.occlusionRects)
      this.dirty.push({ x: x / ratio, y: y / ratio, width: width / ratio, height: height / ratio });
    this.occlusionRects = [];
  }
  private updateOcclusion(now: number, stable: boolean): void {
    const focus = this.keyboardTarget(), hover = this.hovered;
    if (!stable || this.reducedMotion?.matches || this.paintedFocus !== focus) {
      this.paintedFocus = focus;
      this.hoverOrder.snap(hover); this.restoreOrder();
      return;
    }
    if (!this.hoverOrder.retarget(hover, now)) {
      if (this.occlusionRects.length && !this.hoverOrder.active(now)) {
        this.hoverOrder.snap(hover); this.restoreOrder();
      }
      return;
    }

    this.restoreOrder();
    // Only a promoted marker can reverse order with a neighbor. Intersect
    // their sprite extents, not hit targets; include count badges and shadows.
    // Keep separate damaged regions when the pointer jumps across the map.
    const old = this.hoverOrder.layers(now).map(layer => layer.top);
    const ratio = this.renderRatio;
    const rank = (entry: Entry, top?: Entry) => entry === top ? 2 : entry === focus ? 1 : 0;
    const above = (a: Entry, b: Entry, top?: Entry) => (rank(a, top) - rank(b, top) || compareEntries(a, b)) > 0;
    for (const entry of new Set([...old, hover])) {
      if (!entry) continue;
      this.project(entry);
      if (!entry.visible) continue;
      const a = bounds(entry);
      // A retained batch can replay a crop directly from its instance data.
      // Bound the crop by the promoted icon instead of walking dense neighbors.
      let overlap: Rect | undefined = this.batch?.mesh?.clipped ? a : undefined;
      if (!overlap) for (const neighbor of this.query(a)) {
        if (neighbor === entry || !neighbor.visible) continue;
        const b = bounds(neighbor);
        if (!intersects(a, b)) continue;
        const next = above(entry, neighbor, hover);
        if (!old.some(top => above(entry, neighbor, top) !== next)) continue;
        const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
        const cut = { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x,
          height: Math.min(a.y + a.height, b.y + b.height) - y };
        overlap = overlap ? envelope(overlap, cut) : cut;
      }
      if (!overlap) continue;
      const x = Math.max(0, Math.floor(overlap.x * ratio)), y = Math.max(0, Math.floor(overlap.y * ratio));
      const width = Math.min(this.canvas.width, Math.ceil((overlap.x + overlap.width) * ratio)) - x;
      const height = Math.min(this.canvas.height, Math.ceil((overlap.y + overlap.height) * ratio)) - y;
      if (width <= 0 || height <= 0) continue;
      let rect = { x, y, width, height };
      // Overlapping crops must be combined, otherwise copying a crop would
      // replace already blended pixels with an independent set of weights.
      for (let i = 0; i < this.occlusionRects.length;) {
        if (!intersects(rect, this.occlusionRects[i])) { i++; continue; }
        rect = envelope(rect, this.occlusionRects.splice(i, 1)[0]); i = 0;
      }
      this.occlusionRects.push(rect);
    }
    if (!this.occlusionRects.length) this.hoverOrder.snap(hover);
  }
  private draw = (now: number, stableCamera = true): void => {
    // Some embedded browsers/emulators change DPR without a resolution event.
    // Reconcile on the next paint as well; no polling timer or idle rendering needed.
    if (!this.disposed && this.deviceRatio !== (window.devicePixelRatio || 1)) this.displayChanged();
    if (this.disposed) return;
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    // A region transaction changes the camera before replacing membership. Paint
    // only its complete scene; ordinary fractional camera moves remain synchronous.
    if (isRegionSwitching(this.map)) { this.full = true; return; }
    this.painter.beginFrame(now);
    for (const entry of this.pendingMotion) {
      entry.offsetX?.to(0, now, clusterTiming.move); entry.offsetY?.to(0, now, clusterTiming.move);
      entry.reveal?.to(1, now, clusterTiming.reveal); entry.clusterUntil = now + clusterTiming.move;
    }
    this.pendingMotion.clear();
    for (const entry of this.changed) this.read(entry, now);
    this.changed.clear();
    // Selection-only edits have no effect on stacking, artwork or lifetime.
    // Ordinary changes above already reconciled any simultaneous state edits.
    if (this.selections.length) {
      for (const entry of this.selections) {
        if (!this.batch?.mesh) {
          if (this.entries.get(entry.marker) === entry) this.read(entry, now);
          continue;
        }
        const before = entry.motion;
        const selected = getMarkerState(entry.marker).selected;
        if (before.state?.selected === selected) continue;
        const flags = (before.flags & ~1) | +selected;
        entry.motion = this.motionPool.transition(before, flags, now, entry.art.noFrame, !!entry.art.count, !!entry.art.subImage);
        this.transition(entry, now);
      }
      this.selections.length = 0;
    }
    for (const [marker, ghost] of this.ghosts) {
      if (!Number.isFinite(ghost.start)) ghost.start = now;
      if (ghost.last) this.dirty.push(ghost.last);
      if (now >= ghost.start + clusterTiming.move) {
        this.batch?.release(ghost); this.ghosts.delete(marker);
      }
    }
    const reordered = this.reorder;
    if (reordered) {
      this.dropMesh();
      this.ordered = [...this.entries.values()].sort(compareEntries);
      this.reorder = false;
    }
    if (this.indexDirty) this.rebuildIndex();
    const viewportSize = this.map.getSize();
    // Keep the bounded pan buffer through zooms. Shrinking and regrowing the GPU
    // drawing buffer around each zoom can stall the driver and has the same peak allocation.
    const padding = canvasPadding(viewportSize.x, viewportSize.y);
    const size = viewportSize.add([padding * 2, padding * 2]);
    const pixelWidth = Math.ceil(size.x * this.renderRatio), pixelHeight = Math.ceil(size.y * this.renderRatio);
    const resized = size.x !== this.width || size.y !== this.height || this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight;
    if (resized) {
      this.width = size.x; this.height = size.y;
      this.canvas.width = pixelWidth; this.canvas.height = pixelHeight;
      this.canvas.style.width = `${pixelWidth / this.renderRatio}px`; this.canvas.style.height = `${pixelHeight / this.renderRatio}px`; this.full = true;
    }
    const viewportLayer = this.map.containerPointToLayerPoint(L.point(0, 0));
    const viewportOrigin = this.map.getPixelOrigin().add(viewportLayer);
    const shift = viewportOrigin.subtract(this.renderOrigin);
    const retained = padding > 0 && !resized && !this.animation && this.cachedZoom === this.map.getZoom()
      && shift.x >= 0 && shift.y >= 0 && shift.x + viewportSize.x <= this.width && shift.y + viewportSize.y <= this.height;
    const offset = retained ? this.renderOrigin.subtract(this.map.getPixelOrigin()) : viewportLayer.subtract([padding, padding]);
    if (!retained && (!this.viewportOffset.equals(shift) || this.cachedZoom !== this.map.getZoom())) this.full = true;
    this.viewportOffset = retained ? shift : L.point(padding, padding);
    const view = { x: this.viewportOffset.x, y: this.viewportOffset.y, width: viewportSize.x, height: viewportSize.y };
    this.cachedZoom = this.map.getZoom();
    if (!this.canvasOffset?.equals(offset)) { L.DomUtil.setPosition(this.canvas, offset); this.canvasOffset = offset; }
    if (this.full || this.animation) {
      const animation = this.animation;
      const camera = animation && !(animation.from instanceof Map) ? animation.from : undefined;
      const origin = camera ? camera.origin.subtract(this.viewportOffset) : this.map.getPixelOrigin().add(offset);
      const scale = camera?.scale ?? this.map.getZoomScale(this.map.getZoom(), 0);
      const progress = animation ? ease((now - animation.start) / 250, [0, 0, 0.25, 1]) : 1;
      const targetScale = animation ? this.map.getZoomScale(animation.zoom, 0) : scale;
      const targetOrigin = animation ? (this.map as L.Map & { _getNewPixelOrigin(center: L.LatLng, zoom: number): L.Point })
        ._getNewPixelOrigin(animation.center, animation.zoom).add(offset) : origin;
      this.renderScale = scale + (targetScale - scale) * progress;
      this.renderOrigin = L.point(origin.x + (targetOrigin.x - origin.x) * progress, origin.y + (targetOrigin.y - origin.y) * progress);
      this.projectedByGPU = !!this.batch?.mesh;
      if (!this.projectedByGPU) for (const entry of this.ordered) {
        if (animation && (animation.from instanceof Map || entry.order >= animation.sequence)) {
          const targetX = entry.base.x * targetScale - targetOrigin.x, targetY = entry.base.y * targetScale - targetOrigin.y;
          const from = animation.from instanceof Map ? animation.from.get(entry) : undefined;
          entry.x = from ? from.x + this.viewportOffset.x + (targetX - from.x - this.viewportOffset.x) * progress : targetX;
          entry.y = from ? from.y + this.viewportOffset.y + (targetY - from.y - this.viewportOffset.y) * progress : targetY;
        } else {
          entry.x = entry.base.x * this.renderScale - this.renderOrigin.x + (entry.offsetX?.value(now) ?? 0);
          entry.y = entry.base.y * this.renderScale - this.renderOrigin.y + (entry.offsetY?.value(now) ?? 0);
        }
        this.updateVisibility(entry, view);
      }
      this.full = true;
    } else {
      if (this.view && !this.projectedByGPU) this.updatePan(this.view, view);
      for (const entry of this.moving) {
        this.dirty.push(bounds(entry));
        entry.x = entry.base.x * this.renderScale - this.renderOrigin.x + (entry.offsetX?.value(now) ?? 0);
        entry.y = entry.base.y * this.renderScale - this.renderOrigin.y + (entry.offsetY?.value(now) ?? 0);
        this.updateVisibility(entry, view);
      }
    }
    if (this.batch?.mesh && this.projectedByGPU && (this.full || this.view?.x !== view.x || this.view.y !== view.y)) {
      this.batch.mesh.viewport(this.renderScale, this.renderOrigin.x + view.x, this.renderOrigin.y + view.y,
        view.width, view.height, this.crossViewport);
    }
    this.view = view;
    // Include the terminal frame before retiring motion; otherwise the previous subpixel pose sticks.
    for (const entry of this.moving) if (!entry.offsetX?.active(now) && !entry.offsetY?.active(now)) this.moving.delete(entry);
    if (this.ghosts.size) {
      const origin = this.map.getPixelOrigin().add(offset), scale = this.map.getZoomScale(this.map.getZoom(), 0);
      for (const ghost of this.ghosts.values()) {
        const { x, y } = this.ghostPose(ghost, now, origin, scale);
        const sprite = ghost.sprite;
        ghost.last = { x: x + sprite.x, y: y + sprite.y, width: sprite.width, height: sprite.height };
        this.dirty.push(ghost.last);
      }
    }
    // Reuse only the coordinates just measured by pointermove. Reading the
    // container again after changing its cursor forces a synchronous layout.
    // Still re-test the current silhouettes, opacity, focus and paint order.
    const point = stableCamera && !this.full ? this.pointerPoint : undefined;
    this.pointerPoint = undefined;
    if (this.pointer && !this.pointer.buttons)
      this.setHovered(point ? this.pick(point, false) : this.hit(this.pointer), this.pointer);
    this.backdrops?.sync(this.completedBadgePositions(now, view, offset));
    this.positionDetail();
    this.updateOcclusion(now, stableCamera && !reordered && !resized && !this.animation
      && !this.zooming && !this.ghosts.size && !this.moving.size && !this.pendingSwap);
    const blend = this.batch?.mesh?.setOrder(this.occlusionRects.length && this.batch.nativeSize
      ? this.hoverOrder.layers(now) : undefined);
    if (blend && !this.full) for (const { x, y, width, height } of this.occlusionRects) {
      const d = this.renderRatio;
      this.dirty.push({ x: x / d, y: y / d, width: width / d, height: height / d });
    }
    const animating = this.advanceCohorts(view, now);
    if (!this.full) for (const entry of this.active) {
      this.project(entry);
      if (entry.visible) this.dirty.push(bounds(entry));
    }
    if (!this.batch && this.dirty.length > 32) this.full = true;
    const needsPaint = this.full || this.dirty.length > 0;
    if (this.batch && this.width > 0 && this.height > 0) {
      try {
        if (needsPaint) {
          this.paintBatch(now, !this.occlusionRects.length || !!blend);
          const display = this.batch.display;
          if (display !== this.canvas) {
            display.className = this.canvas.className;
            display.setAttribute('aria-hidden', 'true');
            display.style.cssText = this.canvas.style.cssText;
            L.DomUtil.setPosition(display, offset);
            this.canvas.replaceWith(display);
            this.canvas = display;
          }
        }
        if (this.occlusionRects.length && !blend) this.paintOcclusion(now);
      } catch (error) {
        this.fallback2D(error instanceof Error ? error.message : 'GPU raster unavailable');
        this.hoverOrder.snap(this.hovered); this.restoreOrder();
      }
    }
    if (!this.batch) {
      if (needsPaint || this.full) this.paintCanvas(now);
      if (this.occlusionRects.length) this.paintOcclusion(now);
    }
    if (this.pendingSwap) {
      this.pendingSwap.canvas.replaceWith(this.canvas); this.pendingSwap.batch.dispose(); this.pendingSwap = undefined;
    }
    this.full = false; this.dirty = [];
    let needsFrame = !!(animating || this.animation || this.ghosts.size || this.occlusionRects.length);
    for (const entry of this.active) {
      if (entry.motion.state?.appearing && now >= entry.motion.fadeStart + visibilityDuration) {
        setMarkerState(entry.marker, { appearing: false });
      }
      if (!entry.motion.active(now) && !entry.offsetX?.active(now) && !entry.offsetY?.active(now) && !entry.reveal?.active(now)) {
        this.active.delete(entry);
        this.batch?.mesh?.change(entry, now);
      }
      else if (entry.onscreen) needsFrame = true;
    }
    if (needsFrame) this.request();
    if (!stableCamera && this.frame) {
      // The camera driver queues its next animation frame after map.move
      // returns. Place our continuation behind it so we don't paint the
      // previous camera's hover transition just before painting the new one.
      const frame = this.frame;
      queueMicrotask(() => { if (this.frame === frame) this.deferFrame(); });
    }
  };
  private *completedBadgePositions(now: number, view: Rect, offset: L.Point): IterableIterator<BadgeBackdropPosition> {
    for (const entry of this.completedBadges) {
      this.project(entry);
      if (!entry.visible || !entry.onscreen || !this.painter.isArtReady(entry.art)
        || entry.opacity <= 0 || entry.reveal?.value(now) === 0) continue;
      const badge = this.painter.countBadge(entry.art);
      if (!badge) continue;
      const x = entry.x + badge.x;
      const y = entry.y + badge.y + markerBodyOffset(entry.art);
      if (intersects({ x, y, width: badge.width, height: badge.height }, view))
        yield { owner: entry, x: x + offset.x, y: y + offset.y, width: badge.width, height: badge.height };
    }
  }
  private paintCanvas(now: number): void {
    const ctx = this.context!;
    ctx.setTransform(this.renderRatio, 0, 0, this.renderRatio, 0, 0);
    // Paths are NOT part of save/restore. A previous dirty union must not survive this frame.
    ctx.beginPath(); ctx.save();
    let candidates: Entry[];
    if (this.full) {
      ctx.clearRect(0, 0, this.width, this.height);
      candidates = this.ordered;
    } else {
      const found = new Set<Entry>();
      for (const rect of this.dirty) {
        const aligned = { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width) + 2, height: Math.ceil(rect.height) + 2 };
        ctx.rect(aligned.x, aligned.y, aligned.width, aligned.height);
        for (const entry of this.query(aligned)) found.add(entry);
      }
      // Clip the union once. Overlapping dirty rectangles never blend a point twice.
      ctx.clip(); ctx.clearRect(0, 0, this.width, this.height); ctx.beginPath();
      candidates = [...found].sort(compareEntries);
    }
    this.paintItems(candidates, now, this.hovered, ctx);
    ctx.restore();
  }
  private paintOcclusion(now: number): void {
    const layerWeights = this.hoverOrder.layers(now), ratio = this.renderRatio;
    const output = this.context ?? this.canvas.getContext('2d')!;
    const composite = this.occlusion ??= new OcclusionComposite();
    for (const rect of this.occlusionRects) {
      const area = { x: rect.x / ratio, y: rect.y / ratio, width: rect.width / ratio, height: rect.height / ratio };
      const found = this.batch?.mesh ? [] : this.query(area).sort(compareEntries);
      const local = new Map<Entry | undefined, number>();
      for (const { top, weight } of layerWeights) {
        const candidate = top && top.visible && inRect(top, area) ? top : undefined;
        local.set(candidate, (local.get(candidate) ?? 0) + weight);
      }
      const layers = [...local].map(([top, weight]) => ({ top, weight }));
      composite.paint(output, rect, layers, (target, top) => {
        if (this.batch?.mesh) {
          this.batch.mesh.prepare(now, this.renderScale, this.renderOrigin, top, this.keyboardTarget());
          this.batch.paintCrop(target, rect, 0, () => {});
        }
        else if (this.batch) this.batch.paintCrop(target, rect, found.length * 3, () => this.paintItems(found, now, top));
        else {
          target.save(); target.setTransform(1, 0, 0, 1, 0, 0);
          target.clearRect(0, 0, rect.width, rect.height);
          target.setTransform(ratio, 0, 0, ratio, -rect.x, -rect.y);
          this.paintItems(found, now, top, target);
          target.restore();
        }
      });
    }
  }
  private releaseImages(): void {
    this.images?.dispose(); this.images = undefined;
  }
  private retain(batch: CanvasSpriteBatch, shaders: MeshShaders, now: number): void {
    // Whole sprites can outlive font, companion and DPR changes during
    // retention. Release their slots before handing over to the mesh.
    for (const entry of this.ordered) {
      this.releaseEntry(entry);
      entry.sprite = entry.animatedSprite = entry.pulseLayers = undefined;
    }
    if (!this.images?.supports(this.ordered)) {
      this.releaseImages();
      this.images = new MarkerImages(batch.gl, this.painter, this.ordered);
    }
    batch.mesh = new MarkerMesh(batch.gl, batch, this.painter, this.ordered, this.images, shaders);
    batch.mesh.initialize(this.renderScale, now);
    this.projectedByGPU = true;
    this.full = true;
  }
  private paintBatch(now: number, direct: boolean): void {
    const batch = this.batch!;
    if (!batch.mesh && this.ordered.length >= RETAINED_MIN && !this.ghosts.size && !this.moving.size && !this.animation) {
      let visible = 0, drawable = 0;
      const ready = this.ordered.every(entry => {
        if (entry.visible) {
          visible++;
          if (drawable < FIRST_BATCH && this.painter.isArtReady(entry.art)) drawable++;
        }
        return !entry.reveal?.active(now) && !entry.offsetX?.target && !entry.offsetY?.target;
      });
      if (ready && visible >= RETAINED_MIN) {
        // Let shader compilation overlap image decoding. A blank scene
        // needs neither per-marker GPU storage nor an instanced draw.
        if (this.shaders?.ratio !== this.painter.ratio) {
          this.shaders?.dispose();
          this.shaders = new MeshShaders(batch.gl, this.painter.ratio);
        }
        if (drawable >= FIRST_BATCH || drawable * 2 >= visible) this.retain(batch, this.shaders, now);
      }
    }
    if (!batch.mesh) {
      this.releaseImages();
      // Local Canvas2D hover replays overwrite the WebGL scratch buffer.
      // Changing destinations in either direction requires a complete paint.
      if (batch.nativeSize && direct !== batch.presenting) this.full = true;
    }
    const regions = this.full ? [undefined] : damageRegions(this.dirty, this.width, this.height, batch.mesh?.clipped);
    for (const area of regions) {
      const clip = area && area.width * area.height < this.width * this.height * 0.75 ? area : undefined;
      if (batch.mesh) {
        const focus = this.keyboardTarget();
        batch.begin(this.canvas.width, this.canvas.height, this.renderRatio, 0, area, direct);
        batch.mesh.prepare(now, this.renderScale, this.renderOrigin, this.hovered, focus);
        batch.end();
        continue;
      }
      let candidates = this.ordered;
      if (clip) {
        const found = this.query(clip);
        candidates = found.length > this.ordered.length / 2
          ? this.ordered.filter(entry => entry.visible && inRect(entry, clip)) : found.sort(compareEntries);
      }
      batch.begin(this.canvas.width, this.canvas.height, this.renderRatio, candidates.length + 2 * this.active.size + this.ghosts.size,
        clip, direct);
      this.paintItems(candidates, now, this.hovered);
      batch.end();
    }
  }
  /** Both endpoints of a local replay use the same frame time and cached
   * sprites as the normal paint: only the order of compositing changes. */
  private paintItems(candidates: Entry[], now: number, top: Entry | undefined, ctx?: CanvasRenderingContext2D): void {
    const batch = ctx ? undefined : this.batch!;
    const paint = ctx ? (_key: object, sprite: Sprite, x: number, y: number, alpha: number) => {
      const raster = this.painter.raster(sprite);
      ctx.globalAlpha = alpha;
      ctx.drawImage(raster.canvas, x + raster.x, y + raster.y, raster.width, raster.height);
    } : batch!.add.bind(batch);
    const origin = this.map.getPixelOrigin().add(this.canvasOffset ?? L.point(0, 0)), scale = this.map.getZoomScale(this.map.getZoom(), 0);
    for (const entry of this.paintOrder(candidates, top)) {
      if ('target' in entry) {
        const { x, y, alpha } = this.ghostPose(entry, now, origin, scale);
        paint(entry, entry.sprite, x, y, alpha); continue;
      }
      if (!entry.visible) continue;
      if (!entry.sprite && !this.painter.isArtReady(entry.art)) {
        this.painter.preload(entry.art.image); this.painter.preload(entry.art.subImage);
        continue;
      }
      const alpha = entry.opacity * entry.motion.opacity(now) * (entry.reveal?.value(now) ?? 1);
      if (alpha <= 0) continue;
      const parts = this.pulseParts(entry, now, alpha);
      if (parts) {
        if (batch && !entry.usingPulseLayers) {
          batch.release(entry); entry.usingPulseLayers = true; entry.pulseKeys ??= [{}, {}, {}];
        }
        const keys = entry.pulseKeys;
        if (parts.underlay) paint(keys?.[0] ?? entry, parts.underlay, entry.x, entry.y, 1);
        paint(keys?.[1] ?? entry, this.painter.pulse(entry.motion, now), entry.x,
          entry.y + markerBodyOffset(entry.art), 1);
        paint(keys?.[2] ?? entry, parts.overlay, entry.x, entry.y, 1);
      } else {
        if (entry.usingPulseLayers) this.releasePulse(entry);
        const sprite = entry.sprite ?? (entry.motion.paintActive(now) ? (entry.animatedSprite ??= this.painter.animation(entry.art, entry.motion)).render(now)
          : entry.sprite = batch ? this.painter.gpuSprite(entry.art, entry.motion, now) : this.painter.sprite(entry.art, entry.motion, now));
        paint(entry, sprite, entry.x, entry.y, alpha);
      }
    }
  }

  private move = (event: L.LeafletEvent & { pinch?: boolean }): void => {
    this.pointerPoint = undefined;
    this.admissionBounds = undefined;
    // A discrete zoom replaces cluster groups later in this event dispatch. Do
    // not paint thousands of outgoing points or admit their offscreen ghosts.
    if (this.zooming && !this.animation && !event.pinch) { this.full = true; this.request(); return; }
    // Fractional wheel/pinch zoom already runs in rAF and paints in that frame.
    if (!this.animation) this.draw(performance.now(), false);
  };
  private cancelTrim = (): void => { clearTimeout(this.trimTimer); this.trimTimer = undefined; };
  private retireRegion = (): void => {
    this.pointerPoint = undefined;
    this.admissionBounds = undefined;
    this.trimPending = true; this.cancelTrim();
    this.animation = undefined; this.zooming = false;
    for (const ghost of this.ghosts.values()) this.batch?.release(ghost);
    this.ghosts.clear();
    this.pressed = undefined; this.setHovered(undefined); this.showDetail();
    this.hoverOrder.snap(); this.occlusionRects = [];
    // A region replacement destroys the old anchor; no tooltip should fade over the new map.
    this.detail?.dispose(); this.detail = undefined;
    this.backdrops?.clear();
    // Retire the previous region before its coordinate space changes.
    this.dropMesh();
    this.releaseImages();
    this.pendingSwap?.batch.clearDisplay();
    if (this.batch) this.batch.clearDisplay();
    else {
      const context = this.context!;
      context.save(); context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, this.canvas.width, this.canvas.height); context.restore();
    }
    this.full = true;
  };
  private commitRegion = (): void => { this.draw(performance.now(), false); this.queueTrim(); };
  private queueTrim = (): void => {
    this.cancelTrim();
    if (!this.trimPending || this.disposed) return;
    this.trimTimer = setTimeout(() => {
      this.trimTimer = undefined;
      if (this.animation || this.zooming || this.ghosts.size || this.moving.size) { this.queueTrim(); return; }
      this.trimPending = false;
      this.painter.retainAssets(new Set([...this.entries.values()].flatMap(entry => [entry.art.image, entry.art.subImage])));
      try { this.batch?.compact(); }
      catch { this.fallback2D('atlas compaction failed'); }
    }, 500);
  };
  private zoomStart = (): void => { this.zooming = true; };
  private zoom = (event: L.ZoomAnimEvent): void => {
    // Retained coordinates are projected on demand. Snapshot the rendered
    // camera, including pan padding, even if the mesh retires mid-zoom.
    const from = this.projectedByGPU
      ? { scale: this.renderScale, origin: this.renderOrigin.add(this.viewportOffset) }
      : new Map(this.ordered.map(entry => [entry, Number.isFinite(entry.x)
        ? L.point(entry.x, entry.y).subtract(this.viewportOffset) : this.map.latLngToContainerPoint(entry.latlng)]));
    this.animation = { start: performance.now(), from, zoom: event.zoom, center: event.center, sequence: this.sequence };
    for (const entry of this.projectedByGPU ? this.moving : this.entries.values()) {
      entry.offsetX?.jump(0); entry.offsetY?.jump(0);
    }
    this.moving.clear();
    this.request();
  };
  private zoomEnd = (): void => { this.zooming = false; this.animation = undefined; this.full = true; this.request(); };
  private eventPoint(event: MouseEvent): L.Point | undefined {
    if (isRegionSwitching(this.map)) return;
    const target = event.target as Element | null;
    if (target?.nodeType === 1 && target.closest('.leaflet-control,button,input,select,textarea,a,[role="button"],.leaflet-marker-icon')) return undefined;
    return this.map.mouseEventToContainerPoint(event);
  }
  private hit(event: MouseEvent, touch = 'pointerType' in event && event.pointerType === 'touch'): Entry | undefined {
    const point = this.eventPoint(event);
    return point && this.pick(point, touch);
  }
  private pick(position: L.Point, touch: boolean): Entry | undefined {
    const point = position.add(this.viewportOffset);
    const now = performance.now(), focused = this.keyboardTarget();
    const tolerance = touch ? TOUCH_HIT_PADDING : DESKTOP_HIT_PADDING;
    let solid: Entry | undefined, padded: Entry | undefined, near: Entry | undefined, multipleNear = false;
    const above = (entry: Entry, other?: Entry) => !other || (other !== this.hovered && (entry === this.hovered
      || other !== focused && (entry === focused || compareEntries(entry, other) > 0)));
    // The existing world grid is the broad phase. Only nearby CSS-pixel
    // silhouettes participate; neither raster density nor shadow effects matter.
    for (const entry of this.query({ x: point.x, y: point.y, width: 0, height: 0 })) {
      if (!entry.visible || !entry.marker.options.interactive || getMarkerState(entry.marker).opacity <= 0
        || (entry.reveal?.value(now) ?? 1) <= 0 || !this.painter.isArtReady(entry.art)) continue;
      const dx = point.x - entry.x, dy = point.y - entry.y - markerBodyOffset(entry.art);
      const distance = markerHitDistance(this.painter, entry.art, dx, dy, entry.motion.arrow.value(now), tolerance);
      if (distance <= 0) { if (above(entry, solid)) solid = entry; }
      else if (distance <= DESKTOP_HIT_PADDING) { if (above(entry, padded)) padded = entry; }
      else if (distance <= tolerance) {
        if (near) multipleNear = true;
        else near = entry;
      }
    }
    // A visible body always wins over another icon's padding, even when that
    // other icon is currently lifted. Touch gets extra leeway only if unambiguous.
    return solid ?? padded ?? (multipleNear ? undefined : near);
  }
  private dispatch(entry: Entry, type: string, event: Event = new MouseEvent(type)): void {
    // Leaflet's Canvas event adapter retains originalEvent, preclick, marker coordinates,
    // FeatureGroup propagation and bubblingMouseEvents without a synthetic DOM target.
    (this.map as L.Map & { _fireDOMEvent(event: Event, type: string, targets: L.Layer[]): void })
      ._fireDOMEvent(event, type, [entry.marker]);
  }
  private keyboardTarget(): Entry | undefined {
    return this.proxy === this.proxy.ownerDocument.activeElement ? this.focused : undefined;
  }
  private bodyRadius(art: MarkerArt): number {
    return art.noFrame ? 25 : art.progress ? progressRadius(false) + 1.5 : 18;
  }
  private detailAnchor(entry: Entry): Rect {
    this.project(entry);
    // A tap summary can outlive its cluster. At that point keep the anchor at
    // the original icon and do not reserve space for untapped nearby members.
    const current = this.entries.has(entry.marker) && Number.isFinite(entry.x) && Number.isFinite(entry.y);
    const point = current ? L.point(entry.x, entry.y).subtract(this.viewportOffset)
      : this.map.latLngToContainerPoint(entry.latlng);
    const radius = this.bodyRadius(entry.art);
    const icon = entry.marker.options.icon;
    let body = entry.art.progressShape === 'badge' && icon instanceof SceneIcon ? compactClusterBounds(icon.label) : undefined;
    if (entry.art.progressShape === 'diamond') {
      // All five chests share the 33px visible diamond inside the 50px sprite.
      const rail = entry.art.progress ? diamondProgressExtent(50) : 0;
      const start = Math.max(17, rail), end = Math.max(16, rail);
      body = { x: -start, y: -start, width: start + end, height: start + 16 };
    }
    let left = body?.x ?? -radius, top = body?.y ?? -radius;
    let right = body ? body.x + body.width : radius, bottom = body ? body.y + body.height : entry.art.noFrame ? radius : 25;
    for (const part of [this.painter.countBadge(entry.art), current && this.painter.companionBounds(entry.art)]) {
      if (!part) continue;
      left = Math.min(left, part.x); top = Math.min(top, part.y);
      right = Math.max(right, part.x + part.width); bottom = Math.max(bottom, part.y + part.height);
    }
    return { x: point.x + left, y: point.y + markerBodyOffset(entry.art) + top, width: right - left, height: bottom - top };
  }
  private positionDetail(): void {
    if (!this.detailTarget || !this.detail) return;
    const anchor = this.detailAnchor(this.detailTarget);
    const size = this.map.getSize();
    if (intersects(anchor, { x: 0, y: 0, width: size.x, height: size.y }))
      this.detail.show(this.detailTarget, this.detailText, anchor, this.detailTarget.art.progressShape !== undefined);
    else this.detail.hide();
  }
  private showDetail(entry?: Entry): void {
    clearTimeout(this.detailTimer);
    this.detailTimer = undefined;
    const icon = entry?.marker.options.icon;
    if (!entry || !(icon instanceof SceneIcon) || !icon.detail) {
      this.detailTarget = undefined;
      this.detailText = '';
      this.detail?.hide();
      return;
    }
    this.detailTarget = entry;
    this.detailText = icon.detail();
    this.detail ??= new CanvasClusterPopover(this.map.getContainer(), () => this.showDetail());
    this.positionDetail();
  }
  private setHovered(entry?: Entry, event?: MouseEvent): void {
    if (entry === this.hovered) return;
    const previous = this.hovered; this.hovered = entry;
    if (previous) {
      this.read(previous, performance.now()); this.dispatch(previous, 'pointerout', event); this.dispatch(previous, 'mouseout', event);
    }
    if (entry) {
      this.read(entry, performance.now()); this.dispatch(entry, 'pointerover', event); this.dispatch(entry, 'mouseover', event);
    }
    this.showDetail(entry ?? this.keyboardTarget());
    this.map.getContainer().style.cursor = entry ? 'pointer' : '';
    this.request();
  }
  private nativeTarget(event: Event): boolean {
    return !!event.target && this.semantic.contains(event.target as Node);
  }
  private pointerMove = (event: PointerEvent): void => {
    if (this.nativeTarget(event)) return;
    if (event.pointerType === 'touch') { this.clearTouchHover(event); return; }
    this.pointer = event;
    const point = event.buttons ? undefined : this.eventPoint(event);
    this.pointerPoint = point;
    this.setHovered(point && this.pick(point, false), event);
    if (!this.frame) this.pointerPoint = undefined;
  };
  private pointerLeave = (): void => { this.pointerPoint = undefined; this.pointer = undefined; this.setHovered(undefined); };
  private clearTouchHover(event: PointerEvent): void {
    this.pointerPoint = undefined; this.pointer = undefined; this.setHovered(undefined, event);
    this.hoverOrder.snap();
    if (this.occlusionRects.length) { this.restoreOrder(); this.request(); }
  }
  private pointerDown = (event: PointerEvent): void => {
    if (!this.nativeTarget(event)) {
      const touch = event.pointerType === 'touch';
      if (touch) this.clearTouchHover(event);
      if (this.detailTimer) this.showDetail();
      this.pressed = { entry: this.hit(event), x: event.clientX, y: event.clientY, touch };
    }
  };
  private click = (event: MouseEvent): void => {
    if (this.nativeTarget(event)) return;
    const pressed = this.pressed;
    this.pressed = undefined;
    const entry = this.hit(event, pressed?.touch);
    if (!entry) return;
    // Canvas targets bypass Leaflet's DOM target search, including its drag guard.
    if ((this.map as L.Map & { _draggableMoved(layer: L.Layer): boolean })._draggableMoved(entry.marker)) return;
    if (pressed && (pressed.entry !== entry || Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 3)) return;
    event.stopImmediatePropagation(); event.preventDefault();
    this.dispatch(entry, 'click', event);
    // Expansion removes the representative. Keep its tapped summary briefly at the original location.
    if (pressed?.touch && entry.art.progress !== undefined) {
      this.showDetail(entry);
      this.detailTimer = setTimeout(() => this.showDetail(), 1800);
    }
  };
  private doubleClick = (event: MouseEvent): void => {
    if (this.nativeTarget(event)) return;
    const entry = this.hit(event);
    if (entry) { event.stopImmediatePropagation(); event.preventDefault(); this.dispatch(entry, 'dblclick', event); }
  };
  private contextMenu = (event: MouseEvent): void => {
    if (this.nativeTarget(event)) return;
    if (event.altKey) return;
    const entry = this.hit(event);
    if (!entry) return;
    event.stopImmediatePropagation(); event.preventDefault();
    this.dispatch(entry, 'contextmenu', event);
  };
  private refreshProxy(): void {
    if (!this.focused) for (const entry of this.entries.values()) {
      if (entry.marker.options.keyboard && entry.marker.options.interactive) { this.focused = entry; break; }
    }
    const icon = this.focused?.marker.options.icon;
    const tabIndex = this.focused ? 0 : -1, label = icon instanceof SceneIcon ? icon.label : 'Map markers';
    if (this.proxy.tabIndex !== tabIndex) this.proxy.tabIndex = tabIndex;
    const description = icon instanceof SceneIcon ? icon.detail?.() : undefined;
    const accessibleLabel = description ? `${label}, ${description}` : label;
    if (this.proxy.getAttribute('aria-label') !== accessibleLabel) this.proxy.setAttribute('aria-label', accessibleLabel);
  }
  private focus = (event: FocusEvent): void => {
    this.showDetail(event.type === 'focusin' ? this.focused : this.hovered);
    if (this.focused) {
      this.changed.add(this.focused); this.request();
      if (this.proxy === this.proxy.ownerDocument.activeElement && !this.map.getBounds().contains(this.focused.latlng))
        this.map.panTo(this.focused.latlng);
    }
  };
  private keyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.detailTarget) {
      this.showDetail();
      return;
    }
    const delta = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
    if (!delta) return;
    const entries = this.ordered.filter(entry => entry.marker.options.keyboard && entry.marker.options.interactive).sort(compareBase);
    if (!entries.length) return;
    event.preventDefault(); event.stopPropagation();
    // Arrow navigation takes over from an idle pointer and keeps its own order.
    this.pointerLeave();
    if (this.focused) this.changed.add(this.focused);
    this.focused = entries[(entries.indexOf(this.focused!) + delta + entries.length) % entries.length];
    this.refreshProxy(); this.showDetail(this.focused); this.changed.add(this.focused); this.request();
    if (!this.map.getBounds().contains(this.focused.latlng)) this.map.panTo(this.focused.latlng);
  };
  private proxyClick = (event: MouseEvent): void => {
    event.stopPropagation();
    if (this.focused) this.dispatch(this.focused, 'click', event);
  };
  private fontsLoaded = (): void => {
    if (this.disposed) return;
    this.readOfficialStyles(false);
    this.painter.fontVersion++;
    if (this.batch?.mesh) {
      this.batch.mesh.invalidate('font');
      this.full = true; this.request();
      return;
    }
    for (const entry of this.entries.values()) if (entry.art.tier || entry.art.count) this.invalidate(entry);
  };
  private dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true; cancelAnimationFrame(this.frame); this.painter.dispose(); this.showDetail(); this.detail?.dispose();
    this.cancelTrim();
    this.releaseImages(); this.shaders?.dispose();
    this.batch?.dispose(); this.pendingSwap?.batch.dispose();
    this.map.off('move resize viewreset', this.move); this.map.off('zoomstart', this.zoomStart); this.map.off('zoomanim', this.zoom); this.map.off('zoomend', this.zoomEnd); this.map.off('unload', this.dispose);
    this.map.off('talos:regionSwitchStart', this.retireRegion);
    this.map.off('talos:regionSwitched', this.commitRegion);
    this.map.off('moveend', this.queueTrim); this.map.off('movestart', this.cancelTrim);
    const container = this.map.getContainer();
    container.removeEventListener('pointermove', this.pointerMove, true); container.removeEventListener('pointerleave', this.pointerLeave);
    container.removeEventListener('pointercancel', this.pointerLeave);
    container.removeEventListener('pointerdown', this.pointerDown, true); container.removeEventListener('click', this.click, true); container.removeEventListener('dblclick', this.doubleClick, true);
    container.removeEventListener('contextmenu', this.contextMenu, true);
    this.proxy.removeEventListener('keydown', this.keyDown); this.proxy.removeEventListener('click', this.proxyClick);
    this.semantic.removeEventListener('focusin', this.focus); this.semantic.removeEventListener('focusout', this.focus);
    document.fonts?.removeEventListener('loadingdone', this.fontsLoaded);
    this.resolution?.removeEventListener('change', this.displayChanged);
    this.occlusion = undefined; this.occlusionRects = []; this.hoverOrder.snap(); this.paintedFocus = undefined;
    for (const marker of this.entries.keys()) marker[visualChanged] = undefined;
    this.selections.length = 0;
    this.cohorts.clear();
    window.removeEventListener('resize', this.displayChanged);
    this.backdrops?.clear();
    this.canvas.remove(); this.pendingSwap?.canvas.remove(); this.semantic.remove(); container.style.cursor = '';
    this.entries.clear(); this.completedBadges.clear(); this.grid.clear(); this.ordered = []; this.active.clear(); this.moving.clear(); this.changed.clear(); this.pendingMotion.clear(); this.animation = undefined; this.ghosts.clear(); this.artEntries.clear();
    this.focused = undefined; this.hovered = undefined; this.pointer = undefined; this.pressed = undefined;
    surfaces.delete(this.map);
  };
}
