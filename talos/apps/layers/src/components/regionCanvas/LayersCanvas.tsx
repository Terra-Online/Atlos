import portalStyles from '../portal/portalButton.module.scss';
import { worldLabels } from '../worldCanvas/worldLabels';
import { cloneElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { SquareButton } from '@/component/button/button';
import { getLoadedSubregionMarkers, MARKER_TYPE_DICT } from '@/data/marker';
import { findBehaviorForMarker } from '@/data/marker/behavior';
import { SUBREGION_DICT } from '@/data/map';
import { mapRegionKeyToLocaleCode } from '@/data/map/label/placeIndex';
import { useLocale, useTranslateGame, useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { RubyText } from '@/locale/RubyText';
import { useTheme } from '@/platform/useTheme';
import { activateMarker } from '@/services/map/selection/activateMarker';
import { createMarkerArt } from '@/services/map/markerArt';
import { MarkerPainter, type MarkerArt, type Sprite } from '@/services/map/core/canvas/canvasMarkerPaint';
import { MarkerMotionPool, Motion, type MarkerMotion } from '@/services/map/core/canvas/canvasMarkerMotion';
import { readMarkerStyles } from '@/services/map/core/canvas/canvasMarkerStyle';
import { getLayerByTier } from '@/store/layer';
import { openMapPoint, type SharedPointTarget } from '@/services/map/navigation';
import { getSubregionName } from '@/services/map/subregionLabel';
import { useDisplayedPointProgress } from '@/store/guideProgress';
import { useMarkerStore } from '@/store/marker';
import useViewState, { type LayerView } from '@/store/viewState';
import { useHideCompletedMarkers, useTriggerlabelName, useUiPrefsStore } from '@/store/uiPrefs';
import { localName, type Destination, type Floor, type Portal, type Position, type Region } from '../../model/region';
import { elevationMatchesAnchor, markerMatchesHeight, resolveElevationSlice, syncMarkerVisibility } from '../../model/elevationCursor';
import { createRegionGraphics, createScene, type GraphicsCache, type MapScene, type RegionView } from '../../scene/region/scene';
import type { TrackerSample, TrackerView } from '../../scene/tracker/trackerCamera';
import { createSpatialBehaviorScene } from '../../scene/elements/behaviorScene';
import { createMarkerOcclusion, markerBounds } from './annotationLayout';
import { PortalButton } from '../portal/PortalButton';
import { portalArrowSize, separatePortalLabels } from '../portal/portalArrow';
import { readFramingHud, readFramingLayout, watchFramingLayout } from '../../scene/region/framingLayout';
import { regionComposition } from '../../scene/region/regionComposition';
import type { Rect } from '../../scene/region/regionFraming';
import styles from './layersCanvas.module.scss';
import labelStyles from '@/services/map/label.module.scss';

const previewPulseDuration = 3500;
const markerArt = new Map<string, MarkerArt>();

export function LayersCanvas({ compact, graphicsCache, region, arrival, pointId, navigation, locator, view, remembered, reveal, navigating, floor, floorExplicit = true, onFloor, elevation, onElevation, onTravel,
    trackerSample, trackerView, onTrackerDetach, onSceneReady, error, retry }: {
    compact: boolean;
    graphicsCache?: GraphicsCache;
    region?: Region;
    arrival?: Position;
    pointId?: string;
    navigation?: SharedPointTarget;
    locator?: boolean;
    view?: RegionView;
    remembered?: LayerView;
    reveal?: boolean;
    navigating: boolean;
    floor: number | null;
    floorExplicit?: boolean;
    onFloor: (id: number | null) => void;
    elevation?: number | null;
    onElevation?: (value: number | null) => void;
    onTravel: (target: Destination) => void;
    trackerSample: TrackerSample | null;
    trackerView: TrackerView;
    onTrackerDetach: () => void;
    onSceneReady: (scene: MapScene | undefined) => void;
    error?: string;
    retry: () => void;
}) {
    const host = useRef<HTMLDivElement>(null);
    const overlay = useRef<HTMLDivElement>(null);
    const painterRef = useRef<MarkerPainter>(null);
    const motionPool = useRef(new MarkerMotionPool());
    const motions = useRef(new WeakMap<HTMLElement, MarkerMotion>());
    const visibilityMotions = useRef(new Map<string, Motion>());
    const graphics = useRef<ReturnType<typeof createRegionGraphics>>(undefined);
    const activeScene = useRef<{ map: MapScene; refreshLayout: () => void; dispose: (retain?: boolean) => void }>(undefined);
    const theme = useTheme();
    const dark = theme === 'dark';
    const tracker = useRef({ dark, view: trackerView, sample: trackerSample });
    useLayoutEffect(() => {
        tracker.current = { dark, view: trackerView, sample: trackerSample };
    }, [dark, trackerView, trackerSample]);
    const selectFloor = useCallback((next: number | null) => {
        onTrackerDetach();
        onFloor(next);
    }, [onFloor, onTrackerDetach]);
    const temporary = Boolean(locator || pointId);
    const entry = useMemo(() => ({ region, arrival, view, remembered, reveal, temporary, selectFloor, onSceneReady }),
        [region, arrival, view, remembered, reveal, temporary, selectFloor, onSceneReady]);
    const [mountedScene, setMountedScene] = useState<{ entry: typeof entry; map: MapScene }>();
    const scene = mountedScene?.entry === entry ? mountedScene.map : undefined;
    const previewScene = useRef<MapScene>(undefined);
    const previewPulse = useRef<{ pointId: string; until: number }>(undefined);
    const [graphicsError, setGraphicsError] = useState<string>();
    const [graphicsAttempt, setGraphicsAttempt] = useState(0);
    const retryGraphics = useCallback(() => {
        activeScene.current?.dispose();
        activeScene.current = undefined;
        graphics.current?.dispose();
        graphics.current = undefined;
        setMountedScene(undefined);
        setGraphicsError(undefined);
        setGraphicsAttempt((attempt) => attempt + 1);
    }, []);
    const compactLayout = useRef(compact);
    useLayoutEffect(() => {
        if (compactLayout.current === compact) return;
        compactLayout.current = compact;
        const active = activeScene.current;
        active?.refreshLayout();
        active?.map.invalidate();
    }, [compact]);
    const locale = useLocale();
    const [, , , , retryLabel, , loadFailed] = worldLabels[locale];
    const tGame = useTranslateGame();
    const tUI = useTranslateUI();
    const portalText = useCallback((portal: Portal) =>
        localName(portal.names, locale) || getSubregionName(portal.subregion, tGame), [locale, tGame]);
    const portalTextRef = useRef(portalText);
    const portalHud = useRef<{ rects: Rect[] }>({ rects: [] });
    useLayoutEffect(() => {
        portalTextRef.current = portalText;
        activeScene.current?.map.refitDefault();
    }, [portalText]);
    const filter = useMarkerStore((s) => s.filter);
    const active = useMarkerStore((s) => s.currentActivePoint);
    const selectedPoints = useMarkerStore((s) => s.selectedPoints);
    const temporaryPoints = useMarkerStore((s) => s.temporarySelectedPoints);
    const progress = useDisplayedPointProgress();
    const progressEnabled = useUiPrefsStore((s) => s.prefsMarkerProgressEnabled);
    const hideCompleted = useHideCompletedMarkers();
    const showLabels = useTriggerlabelName();
    const tierById = useMemo(() => new Map(region?.floors.map(({ id, number }) => [id, number])), [region]);
    const slice = useMemo(() => region && elevation != null ? resolveElevationSlice(region, elevation) : null,
        [region, elevation]);
    const activePoint = active && region?.points[active.id];
    const activeId = slice && activePoint && !elevationMatchesAnchor(activePoint, slice) ? undefined : active?.id;
    const activeSubregion = active?.subregId;
    const completed = useMemo(() => new Set(progress), [progress]);
    const activeCollected = Boolean(progressEnabled && activeId && completed.has(activeId));
    const selected = useMemo(() => new Set([...selectedPoints, ...temporaryPoints]), [selectedPoints, temporaryPoints]);
    const markerState = useRef({ activeId, completed, selected, floor, slice });
    useLayoutEffect(() => {
        markerState.current = { activeId, completed, selected, floor, slice };
        scene?.invalidateMarkers();
    }, [scene, activeId, completed, selected, floor, slice]);
    const mappedMarkers = useMemo(() => {
        if (!region) return [];
        return getLoadedSubregionMarkers(region.subregion).flatMap((marker) => {
            const type = MARKER_TYPE_DICT[marker.type];
            const mapped = region.points[marker.id];
            if (!type || !mapped) return [];
            const tier = tierById.get(mapped.floor) ?? 0;
            const key = `${marker.type}:${tier}`;
            let art = markerArt.get(key);
            if (!art) {
                art = { ...createMarkerArt(type), tier: tier ? getLayerByTier(tier) ?? '' : '' };
                markerArt.set(key, art);
            }
            return [{ marker, ...mapped, tier, art }];
        });
    }, [region, tierById]);
    const hiddenCompleted = hideCompleted ? completed : undefined;
    const eligible = useMemo(() => {
        const types = new Set(filter);
        return mappedMarkers.filter((item) => types.has(item.marker.type) && !hiddenCompleted?.has(item.marker.id));
    }, [mappedMarkers, filter, hiddenCompleted]);
    const eligibleIds = useMemo(() => new Set(eligible.map(({ marker }) => marker.id)), [eligible]);
    const activeMarkerId = activePoint && activeSubregion === region?.subregion ? active?.id : undefined;
    const extraMarker = activeMarkerId && !eligibleIds.has(activeMarkerId)
        ? mappedMarkers.find(({ marker }) => marker.id === activeMarkerId) : undefined;
    const markers = useMemo(() => extraMarker ? [extraMarker, ...eligible] : eligible, [eligible, extraMarker]);

    useLayoutEffect(() => {
        const { region, arrival, view, remembered, reveal, temporary, selectFloor, onSceneReady } = entry;
        const departing = activeScene.current;
        activeScene.current = undefined;
        previewScene.current = previewPulse.current = undefined;
        motions.current = new WeakMap();
        visibilityMotions.current.clear();
        const element = host.current;
        if (!region || !element) {
            departing?.dispose();
            setMountedScene(undefined);
            setGraphicsError(undefined);
            return;
        }
        let candidate: MapScene | undefined;
        let prepared: ReturnType<MapScene['takePreparedRegion']>;
        let hudBottom = 0;
        try {
            if (!graphics.current) {
                const cached = graphicsCache?.take(region);
                if (cached) element.appendChild(cached.renderer.domElement);
                graphics.current = cached ?? createRegionGraphics(element);
            }
            prepared = departing?.map.takePreparedRegion(region);
            candidate = createScene(element, region, selectFloor, () => {
                if (element.closest('[data-map-ui-hidden="true"]')) return { left: 0, bottom: 0 };
                const prefs = useUiPrefsStore.getState();
                return {
                    left: !compactLayout.current && prefs.sidebarOpen ? Math.min(prefs.sidebarWidth, element.clientWidth * 0.55) : 0,
                    bottom: compactLayout.current ? hudBottom : 0,
                };
            }, tracker.current.dark, graphics.current, prepared, (area) => readFramingLayout(element, area, portalTextRef.current, compactLayout.current));
            if (remembered) candidate.restore(remembered, { reveal, arrival });
            else if (view || arrival || reveal) candidate.open(arrival, view, { reveal });
            if (temporary || !useUiPrefsStore.getState().prefsViewStateEnabled) candidate.deferRemembering();
            const initialTracker = tracker.current;
            candidate.setTrackerView(initialTracker.view);
            candidate.setTrackerSample(initialTracker.sample);
            // Draw before disposing the previous materials so Three can reuse their live programs.
            candidate.paint();
        } catch (reason) {
            if (candidate) candidate.dispose();
            else for (const geometry of prepared?.values() ?? []) geometry.dispose();
            setMountedScene(undefined);
            setGraphicsError(reason instanceof Error ? reason.message : String(reason));
            return;
        } finally {
            departing?.dispose();
        }
        const map = candidate;
        const refreshLayout = (refit = true) => {
            const hud = compactLayout.current
                ? element.closest('.app')?.querySelector('[data-layer-mobile-hud]')?.getBoundingClientRect()
                : undefined;
            const bottom = hud?.height ? Math.max(0, element.getBoundingClientRect().bottom - hud.top) : 0;
            if (hudBottom !== bottom) {
                hudBottom = bottom;
                map.invalidate();
            }
            if (region.portals.length) {
                portalHud.current = { rects: compactLayout.current ? readFramingHud(element).occluders : [] };
                map.invalidateMarkers();
            }
            if (refit) map.refitDefault();
        };
        refreshLayout(false);
        const stopWatchingLayout = watchFramingLayout(element, refreshLayout);
        setGraphicsError(undefined);
        setMountedScene({ entry, map });
        onSceneReady(map);
        const saveView = () => {
            const snapshot = map.snapshotRememberedView();
            if (snapshot) useViewState.getState().saveLayerView(snapshot);
        };
        let saveTimer: ReturnType<typeof setTimeout> | undefined;
        const stopWatching = map.onViewChange(() => {
            clearTimeout(saveTimer);
            saveTimer = setTimeout(saveView, 250);
        });
        window.addEventListener('pagehide', saveView);
        saveView();
        activeScene.current = { map, refreshLayout, dispose(retain) {
            stopWatching();
            stopWatchingLayout();
            window.removeEventListener('pagehide', saveView);
            clearTimeout(saveTimer);
            saveView();
            map.dispose(retain);
            onSceneReady(undefined);
        } };
    }, [entry, graphicsAttempt, graphicsCache]);
    useLayoutEffect(() => () => {
        const retain = Boolean(activeScene.current && graphicsCache?.canPark());
        activeScene.current?.dispose(retain);
        activeScene.current = undefined;
        if (retain && graphics.current && graphicsCache) graphicsCache.park(graphics.current);
        else graphics.current?.dispose();
        graphics.current = undefined;
    }, [graphicsCache]);
    useLayoutEffect(() => scene?.focus(floor, undefined, floorExplicit), [scene, floor, floorExplicit]);
    useLayoutEffect(() => scene?.setElevationSlice(slice), [scene, slice]);
    useLayoutEffect(() => scene?.setTheme(dark), [scene, dark]);
    useLayoutEffect(() => scene?.setTrackerView(trackerView), [scene, trackerView]);
    useLayoutEffect(() => scene?.setTrackerSample(trackerSample), [scene, trackerSample, trackerView.bindingKey]);
    useLayoutEffect(() => scene?.onTrackerDetach(onTrackerDetach), [scene, onTrackerDetach]);
    useEffect(() => {
        const doc = host.current?.ownerDocument;
        const leaveElevation = slice && onElevation;
        if (!doc || (!leaveElevation && floor === null) || navigating) return;
        const leaveFloor = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return;
            const target = event.target;
            if (target instanceof HTMLElement &&
                (target.isContentEditable || target.matches('input, textarea, select'))) return;
            if (leaveElevation) leaveElevation(null);
            else selectFloor(null);
        };
        doc.addEventListener('keydown', leaveFloor);
        return () => doc.removeEventListener('keydown', leaveFloor);
    }, [floor, slice, navigating, onElevation, selectFloor]);
    useLayoutEffect(() => {
        if (!scene || !overlay.current) return;
        const painter = new MarkerPainter(Math.ceil(devicePixelRatio), scene.invalidateMarkers, undefined, true);
        painterRef.current = painter;
        readMarkerStyles(painter, overlay.current);
        const fonts = overlay.current.ownerDocument.fonts;
        const updateFonts = () => { painter.fontVersion += 1; scene.invalidateMarkers(); };
        fonts?.addEventListener('loadingdone', updateFonts);
        return () => {
            fonts?.removeEventListener('loadingdone', updateFonts);
            painter.dispose();
            painterRef.current = null;
        };
    }, [scene]);
    useEffect(() => {
        if (!scene || !region) return;
        const id = navigation?.pointId ?? pointId;
        if (!id) return;
        if (!navigation && (previewScene.current === scene || tracker.current.view.follow)) return;
        const marker = getLoadedSubregionMarkers(region.subregion).find((item) => item.id === id);
        const point = region.points[id];
        if (!marker || !point) return;
        previewScene.current = scene;
        const tier = tierById.get(point.floor) || null;
        useMarkerStore.getState().setFilterKeys([marker.type], true);
        openMapPoint(marker, navigation?.content);
        onFloor(tier);
        scene.focus(tier, undefined, true, Boolean(navigation));
        if (navigation) {
            scene.locate(point.position);
        } else {
            if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                previewPulse.current = { pointId: id, until: performance.now() + previewPulseDuration };
            }
            scene.focusPlace(point.position, true);
        }
    }, [scene, region, tierById, onFloor, pointId, navigation]);

    useEffect(() => {
        if (!scene) return;
        scene.showBehavior();
        if (!region || !activeId || activeSubregion !== region.subregion || !region.points[activeId]) return;
        let stale = false;
        void findBehaviorForMarker(region.subregion, activeId).then((records) => {
            if (stale) return;
            const behavior = createSpatialBehaviorScene(records, activeId, region.level, (id) => region.points[id]?.position, region.connections);
            scene.showBehavior(behavior, !activeCollected || records.some(({ kind }) => kind === 'butterfly-path'));
        }).catch((error: unknown) => {
            if (!stale) console.warn('Point routes unavailable:', error);
        });
        return () => { stale = true; };
    }, [scene, region, activeId, activeSubregion, activeCollected]);

    const labels = useMemo(() => !region || !showLabels ? [] : region.labels, [region, showLabels]);
    const floorLabels = useMemo(() => !region || !showLabels ? []
        : region.floors.filter((item) => Boolean(localName(item.names, locale))), [region, showLabels, locale]);
    const portals = useMemo(() => region?.portals ?? [], [region]);
    const allowPortalEdgePlacement = Boolean(region && regionComposition(region.level)?.compactFill);
    const subregionCode = region && SUBREGION_DICT[region.subregion]?.name;
    const regionCode = mapRegionKeyToLocaleCode(region?.regionKey);
    const sitePath = subregionCode ? 'sub.' + subregionCode + '.site.' : 'sub.site.';
    const labelText = useCallback((label: Region['labels'][number]) =>
        (label.site && regionCode && tGame('region.' + regionCode + '.' + sitePath + label.site))
            || localName(label.names, locale), [tGame, locale, regionCode, sitePath]);
    const placeText = floorLabels.map((label) => rubyFontText(localName(label.names, locale))).join('') +
        labels.map((label) => rubyFontText(labelText(label))).join('');
    const portalFontText = portals.map((portal) => rubyFontText(portalText(portal))).join('');
    const fontOwner = useFontRegion(useMemo(() => [
        { faces: ['h', 'r'], text: placeText, localized: 'game' },
        { faces: locale === 'ja-JP' ? ['m'] : ['h'], text: portalFontText, localized: 'game' },
    ], [placeText, portalFontText, locale]));
    useLayoutEffect(() => {
        const layer = overlay.current;
        const painter = painterRef.current;
        if (!layer || !scene || !painter) return;
        const initial = markerState.current;
        const reducedMotion = layer.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
        const anchors = new Map([
            ...floorLabels.flatMap(({ id }) => {
                const point = scene.floorCenter(id);
                return point ? [['floor-' + id, point] as const] : [];
            }),
            ...labels.map(({ id, position: [x, y, z] }) => ['label-' + id, scene.world([x, y + 1.4, z])] as const),
            ...portals.map((portal) => ['portal-' + portal.id, scene.world(portal.position)] as const),
            ...markers.map(({ marker, position }) => ['point-' + marker.id, scene.world(position)] as const),
        ]);
        const byId = new Map(markers.map((entry, order) => [entry.marker.id, { entry, order }]));
        for (const id of visibilityMotions.current.keys()) {
            if (!byId.has(id)) visibilityMotions.current.delete(id);
        }
        const labelByKey = new Map(labels.map((label) => ['label-' + label.id, label]));
        const floorByKey = new Map(floorLabels.map((item) => ['floor-' + item.id, item]));
        const portalByKey = new Map(portals.map((portal) => ['portal-' + portal.id, portal]));
        const bearings = new Map(portals.map(({ id, bearing }) => ['portal-' + id, bearing]));
        const drawables = Array.from(layer.querySelectorAll<HTMLElement>('[data-anchor]')).flatMap((el, index) => {
            const id = el.dataset.anchor ?? '';
            const position = anchors.get(id);
            if (!position) return [];
            const marker = byId.get(el.dataset.pointId ?? '');
            const motion = motions.current.get(el) ?? motionPool.current.initial;
            let visible = true;
            let vis: Motion | undefined;
            if (marker) {
                const { entry } = marker;
                visible = markerMatchesHeight(
                    { id: entry.marker.id, floor: entry.floor, position: entry.position, tier: entry.tier },
                    initial.floor, initial.slice, initial.activeId,
                );
                vis = visibilityMotions.current.get(entry.marker.id);
                if (!vis) {
                    vis = new Motion(visible ? 1 : 0);
                    visibilityMotions.current.set(entry.marker.id, vis);
                }
            }
            const bearing = bearings.get(id);
            const arrowEl = bearing && el.querySelector<HTMLElement>(`.${portalStyles.portalArrow}`);
            const labelEl = bearing && el.querySelector<HTMLElement>(`.${portalStyles.portalLabel}`);
            const portal = bearing && arrowEl && labelEl
                ? { bearing, arrowEl, labelEl, arrowTransform: '', labelTransform: '' }
                : undefined;
            const siteLabel = labelByKey.get(id);
            const floorLabel = floorByKey.get(id);
            const labelButton = siteLabel || floorLabel ? el.querySelector<HTMLButtonElement>('button') ?? undefined : undefined;
            return [{
                el, position, entry: marker?.entry, siteLabel, floorLabel,
                portalSource: portalByKey.get(id), portal, order: marker?.order ?? markers.length + index,
                labelButton, labelWidth: labelButton?.offsetWidth ?? 0, labelHeight: labelButton?.offsetHeight ?? 0,
                visible, vis, visAlpha: visible ? 1 : 0,
                pinned: el.dataset.active === 'true' && !marker, active: false,
                x: 0, y: 0, edge: 0, depth: 0, alpha: 0, bounds: { left: 0, top: 0, size: 0 },
                sprite: undefined as Sprite | undefined, motion, motionAlpha: 1, moving: false, revision: -1,
                domX: NaN, domY: NaN,
            }];
        });
        type Drawable = (typeof drawables)[number];
        const portalDrawables = drawables.filter(({ portal }) => portal !== undefined);
        const markerTargets = new Map(drawables.filter(({ entry }) => entry).map((item) => [item.el, item]));
        const labelButtons = new Map<HTMLElement, Drawable>();
        for (const item of drawables) {
            if (item.labelButton) labelButtons.set(item.labelButton, item);
        }
        const labelResize = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
            for (const { target } of entries) {
                const button = target as HTMLButtonElement;
                const item = labelButtons.get(button);
                if (!item) continue;
                item.labelWidth = button.offsetWidth;
                item.labelHeight = button.offsetHeight;
            }
        }) : undefined;
        if (labelResize) {
            for (const button of labelButtons.keys()) labelResize.observe(button);
        }
        const targets: Drawable[] = [];
        const labelTargets: Drawable[] = [];
        const sprites: Drawable[] = [];
        const moving: Drawable[] = [];
        const occlude = createMarkerOcclusion();
        let keyboardDirty = false;
        let settle: ReturnType<typeof setTimeout> | undefined;
        let projection = -1, markerVersion = -1, revision = 0;
        let placedPortalHud = portalHud.current;
        let state = initial;
        let lastFloor = initial.floor;
        let lastSlice = initial.slice;
        let focused: HTMLElement | undefined;
        let focusVisible: HTMLElement | undefined;
        let hovered: HTMLElement | undefined;
        let hoveredLabel: HTMLElement | undefined;
        let pulsingId: string | undefined;
        let now = 0;

        const positionAnchor = (item: Drawable) => {
            const shown = item.entry ? item.visible && item.alpha > 0 : item.alpha > 0;
            const visibility = shown ? 'visible' : 'hidden';
            const { style } = item.el;
            if (style.visibility !== visibility) style.visibility = visibility;
            if (!shown) return;
            const x = Math.round(item.x * 2) / 2, y = Math.round(item.y * 2) / 2;
            if (item.domX === x && item.domY === y) return;
            item.domX = x;
            item.domY = y;
            style.transform = `translate3d(${x}px,${y}px,0)`;
        };
        const syncKeyboardTargets = () => {
            if (!keyboardDirty) return;
            keyboardDirty = false;
            for (const item of markerTargets.values()) {
                positionAnchor(item);
                const { el, alpha, visible, depth, bounds: { left, top, size } } = item;
                const inert = !visible || alpha < 0.0125 || scene.markerTargetOccluded(left, top, size, depth);
                if (el.inert !== inert) el.inert = inert;
            }
        };
        const beforeTab = (event: KeyboardEvent) => {
            if (event.key === 'Tab' && keyboardDirty && !layer.parentElement?.closest('[inert]')) syncKeyboardTargets();
        };
        layer.ownerDocument.addEventListener('keydown', beforeTab, true);
        const pick = (x: number, y: number): HTMLElement | undefined => {
            for (let i = targets.length - 1; i >= 0; i -= 1) {
                const { el, bounds: { left, top, size }, depth } = targets[i];
                if (x >= left && x <= left + size && y >= top && y <= top + size &&
                    !scene.markerPixelOccluded(x, y, depth)) return el;
            }
            for (let i = labelTargets.length - 1; i >= 0; i -= 1) {
                const item = labelTargets[i];
                const button = item.labelButton!;
                const width = item.labelWidth || (item.labelWidth = button.offsetWidth);
                const height = item.labelHeight || (item.labelHeight = button.offsetHeight);
                if (!width || !height) continue;
                if (x >= item.x - width / 2 && x <= item.x + width / 2 &&
                    y >= item.y - height / 2 && y <= item.y + height / 2) return button;
            }
            return undefined;
        };
        // Match DOM order at equal depth, where the active marker is the first tab stop.
        const backToFront = (a: Drawable, b: Drawable) => Number(a.pinned) - Number(b.pinned) ||
            b.depth - a.depth || Number(b.active) - Number(a.active) || a.order - b.order;

        const updatePlacement = (width: number, height: number, opacity: number, project: boolean) => {
            targets.length = 0;
            labelTargets.length = 0;
            sprites.length = 0;
            occlude.clear();
            if (!opacity) {
                for (const item of markerTargets.values()) item.alpha = 0;
                return;
            }
            if (project) {
                for (const item of drawables) {
                    const p = scene.project(item.position);
                    const x = (p.x + 1) * width / 2, y = (1 - p.y) * height / 2;
                    item.x = x;
                    item.y = y;
                    item.edge = Math.abs(p.z) <= 1
                        ? Math.max(0, Math.min(1, Math.min(x, width - x, y, height - y) / 18)) : 0;
                    item.depth = p.z;
                    if (item.entry && item.edge) markerBounds(x, y, item.entry.art.noFrame, item.bounds);
                }
            }
            const visibleLabels = labels.filter((label) =>
                state.slice ? elevationMatchesAnchor(label, state.slice) : (tierById.get(label.floor) || null) === state.floor);
            const matchesVisibleLabel = (names: Floor['names']) => {
                const entries = Object.entries(names);
                return visibleLabels.some((label) => Object.keys(label.names).length === entries.length &&
                    entries.every(([language, name]) => label.names[language] === name));
            };
            const floorCenter0 = state.slice ? scene.floorCenter(0) : undefined;
            const annotationVisible = ({ siteLabel, floorLabel, portalSource }: Drawable) => {
                if (siteLabel) return state.slice ? elevationMatchesAnchor(siteLabel, state.slice) : (tierById.get(siteLabel.floor) || null) === state.floor;
                if (portalSource) return state.slice ? elevationMatchesAnchor(portalSource, state.slice) : (tierById.get(portalSource.floor) || null) === state.floor;
                if (!floorLabel) return true;
                if (state.slice) {
                    if (floorLabel.id === 0) {
                        if (!floorCenter0 || floorCenter0.y < scene.world([0, state.slice.min, 0]).y ||
                            floorCenter0.y > scene.world([0, state.slice.max, 0]).y) return false;
                    } else if (!state.slice.activeBatchIds.has(floorLabel.id)) return false;
                } else if (state.floor !== null && floorLabel.number !== state.floor) return false;
                // The game can reuse a place name as its floor title. Prefer its authored map anchor.
                return !matchesVisibleLabel(floorLabel.names);
            };
            drawables.sort(backToFront);
            for (let i = drawables.length - 1; i >= 0; i -= 1) {
                const item = drawables[i];
                if (item.entry) {
                    item.alpha = item.edge
                        ? item.visible ? item.edge * occlude.add(item.bounds, item.pinned, item.edge) : item.edge
                        : 0;
                } else {
                    item.alpha = item.edge && annotationVisible(item) ? item.edge : 0;
                }
            }
            const visiblePortals = portalDrawables.flatMap(({ portal, alpha, x, y, order }) => {
                if (!portal || !alpha) return [];
                const { matrix, height: arrowHeight } = scene.portalArrow(portal.bearing);
                const arrowOffset = (arrowHeight - portalArrowSize.height) / 2;
                // projectPortalArrow reuses its matrix on the next call.
                return [{ portal, x, y, order, matrix: [...matrix], arrowHeight, arrowOffset }];
            });
            const shifts = new Map<NonNullable<Drawable['portal']>, { x: number; y: number }>();
            if (compactLayout.current && visiblePortals.length) {
                visiblePortals.sort((a, b) => a.y - b.y || a.x - b.x || a.order - b.order);
                const bounds = visiblePortals.map(({ portal, x, y, matrix, arrowHeight, arrowOffset }) => {
                    const half = portal.labelEl.offsetWidth / 2;
                    const top = y + 16 + arrowOffset + Math.max(0, matrix[1]) * (reducedMotion?.matches ? 0 : 8);
                    const arrowHalf = (Math.abs(matrix[0]) * portalArrowSize.width + Math.abs(matrix[2]) * portalArrowSize.height) / 2;
                    return {
                        label: { left: x - half, right: x + half, top, bottom: top + portal.labelEl.offsetHeight },
                        arrow: { left: x - arrowHalf, right: x + arrowHalf, top: y - arrowHeight / 2, bottom: y + arrowHeight / 2 },
                    };
                });
                const offsets = separatePortalLabels(bounds, portalHud.current.rects, width, height, allowPortalEdgePlacement);
                visiblePortals.forEach(({ portal }, index) => shifts.set(portal, offsets[index]));
            }
            for (const { portal, matrix, arrowOffset } of visiblePortals) {
                const arrowTransform = `matrix(${matrix.join(',')})`;
                const shift = shifts.get(portal);
                const offset = arrowOffset + (shift?.y ?? 0);
                const labelTransform = `translate3d(${shift?.x ?? 0}px, calc(${offset}px + ${Math.max(0, matrix[1])} * var(--portal-arrow-travel)), 0)`;
                if (portal.arrowTransform !== arrowTransform) {
                    portal.arrowEl.style.transform = arrowTransform;
                    portal.arrowTransform = arrowTransform;
                }
                if (portal.labelTransform !== labelTransform) {
                    portal.labelEl.style.transform = labelTransform;
                    portal.labelTransform = labelTransform;
                }
            }
            for (let i = 0; i < drawables.length; i += 1) {
                const item = drawables[i];
                const { el, entry, portal, alpha } = item;
                if (entry) {
                    if (alpha && (item.visible || item.vis!.active(now) || item.vis!.value(now) > 0.001)) sprites.push(item);
                    if (item.visible && alpha >= 0.0125) targets.push(item);
                    else if (!item.visible) {
                        if (el.style.visibility !== 'hidden') el.style.visibility = 'hidden';
                        if (!el.inert) el.inert = true;
                    }
                    continue;
                }
                positionAnchor(item);
                const inert = alpha < 0.045;
                if (el.inert !== inert) el.inert = inert;
                if (item.labelButton && !inert) labelTargets.push(item);
                const opacity = alpha === 1 ? '' : String(alpha);
                if (el.style.opacity !== opacity) el.style.opacity = opacity;
                const zIndex = String((portal ? 2 : 1) * drawables.length + i + 1);
                if (el.style.zIndex !== zIndex) el.style.zIndex = zIndex;
            }
        };

        const updateSprite = (item: Drawable) => {
            const { el, entry, motion: previous, vis } = item;
            const { art, tier, marker: { id } } = entry!;
            const flags = +item.pinned | (+state.completed.has(id) << 1) | (+(tier !== (state.floor ?? 0)) << 2)
                | (+(el === hovered) << 3) | (+(el === focusVisible) << 4) | (+(id === pulsingId) << 5);
            const motion = motionPool.current.transition(previous, flags, now, art.noFrame, false);
            if (motion !== previous) motions.current.set(el, motion);
            item.motion = motion;
            item.sprite = motion.paintActive(now) ? painter.dynamic(art, motion, now) : painter.sprite(art, motion, now);
            item.visAlpha = vis!.value(now);
            item.motionAlpha = motion.opacity(now) * item.visAlpha;
            item.moving = motion.active(now) || vis!.active(now);
            item.revision = revision;
        };
        const drawSprites: Parameters<MapScene['drawMarkerSprites']>[1] = (draw) => {
            // Three clears the framebuffer even when the marker projection and artwork are unchanged.
            for (const { el, sprite, x, y, alpha, motionAlpha, depth } of sprites) {
                const opacity = alpha * motionAlpha;
                if (opacity > 0.001) draw(el, sprite!, x, y, opacity, depth);
            }
        };
        const stop = scene.afterRender((time, frame) => {
            now = time;
            const markerChanged = markerVersion !== frame.markers;
            const project = projection !== frame.projection;
            let placementChanged = project || placedPortalHud !== portalHud.current;
            placedPortalHud = portalHud.current;
            if (markerChanged) {
                markerVersion = frame.markers;
                state = markerState.current;
                const heightChanged = lastFloor !== state.floor || lastSlice !== state.slice;
                lastFloor = state.floor;
                lastSlice = state.slice;
                for (const item of markerTargets.values()) {
                    const id = item.entry!.marker.id;
                    const nextVisible = markerMatchesHeight(
                        { id, floor: item.entry!.floor, position: item.entry!.position, tier: item.entry!.tier },
                        state.floor, state.slice, state.activeId,
                    );
                    if (item.visible !== nextVisible) {
                        item.visible = nextVisible;
                        syncMarkerVisibility(item.vis!, nextVisible, now, Boolean(reducedMotion?.matches));
                        placementChanged = true;
                    }
                    const active = nextVisible && id === state.activeId;
                    const pinned = nextVisible && (active || state.selected.has(id));
                    placementChanged ||= item.pinned !== pinned || item.active !== active;
                    item.active = active;
                    item.pinned = pinned;
                }
                if (heightChanged) placementChanged = true;
                const element = layer.ownerDocument.activeElement;
                focused = element instanceof HTMLElement && markerTargets.has(element) ? element : undefined;
                focusVisible = focused?.matches(':focus-visible') ? focused : undefined;
            }
            if (project) {
                projection = frame.projection;
                const opacity = frame.opacity === 1 ? '' : String(frame.opacity);
                if (layer.style.opacity !== opacity) layer.style.opacity = opacity;
            }
            if (placementChanged) {
                updatePlacement(frame.width, frame.height, frame.opacity, project);
                keyboardDirty = true;
                clearTimeout(settle);
                settle = setTimeout(syncKeyboardTargets, 150);
            }
            const nextHover = scene.hoveredMarker(placementChanged);
            const nextHoverMarker = nextHover && markerTargets.has(nextHover) ? nextHover : undefined;
            const nextHoverLabel = nextHover && labelButtons.has(nextHover) ? nextHover : undefined;
            if (hoveredLabel !== nextHoverLabel) {
                if (hoveredLabel) delete hoveredLabel.dataset.hovered;
                hoveredLabel = nextHoverLabel;
                if (hoveredLabel) hoveredLabel.dataset.hovered = 'true';
            }
            const pulse = previewPulse.current;
            const nextPulse = pulse && state.activeId === pulse.pointId && time < pulse.until ? pulse.pointId : undefined;
            const artworkChanged = markerChanged || hovered !== nextHoverMarker || pulsingId !== nextPulse;
            if (artworkChanged) revision += 1;
            hovered = nextHoverMarker;
            pulsingId = nextPulse;
            if (focused && (placementChanged || markerChanged)) positionAnchor(markerTargets.get(focused)!);

            if (placementChanged || artworkChanged) {
                moving.length = 0;
                for (const item of sprites) {
                    if (item.revision !== revision || item.moving) updateSprite(item);
                    if (item.moving) moving.push(item);
                }
            } else {
                let faded = false;
                let count = 0;
                for (let i = 0; i < moving.length; i += 1) {
                    const item = moving[i];
                    updateSprite(item);
                    if (item.moving) moving[count++] = item;
                    else if (!item.visible) faded = true;
                }
                moving.length = count;
                if (faded) {
                    let kept = 0;
                    for (let i = 0; i < sprites.length; i += 1) {
                        const item = sprites[i];
                        if (item.visible || item.moving || item.visAlpha > 0.001) sprites[kept++] = item;
                    }
                    sprites.length = kept;
                }
            }
            scene.drawMarkerSprites(sprites.length, drawSprites);
            if (moving.length) scene.invalidate();
        }, pick);
        return () => {
            clearTimeout(settle);
            labelResize?.disconnect();
            if (hoveredLabel) delete hoveredLabel.dataset.hovered;
            layer.ownerDocument.removeEventListener('keydown', beforeTab, true);
            stop();
            for (const el of markerTargets.keys()) scene.releaseMarkerSprite(el);
        };
    }, [scene, markers, labels, floorLabels, portals, tierById, allowPortalEdgePlacement]);

    const markerTypes = useMemo(() => Array.from(new Set(markers.map(({ marker }) => marker.type))), [markers]);
    // Compare the translated catalog values so a late locale load updates the cached buttons.
    const markerLabels = JSON.stringify(markerTypes.map((type) => tGame('markerType.key.' + type) || type));
    const markerButtons = useMemo(() => {
        const names = JSON.parse(markerLabels) as string[];
        const labelByType = new Map(markerTypes.map((type, i) => [type, names[i]]));
        return markers.map(({ marker, art }) =>
            <button type="button" key={marker.id} data-anchor={'point-' + marker.id}
                data-point-id={marker.id} data-active={false}
                className={classNames(styles.markerTarget, art.noFrame && styles.noFrame)}
                aria-label={labelByType.get(marker.type)}
                onFocus={scene?.invalidateMarkers} onBlur={scene?.invalidateMarkers}
                onClick={() => {
                    onTrackerDetach();
                    activateMarker(marker);
                    openMapPoint(marker);
                }} />,
        );
    }, [markers, markerTypes, markerLabels, scene, onTrackerDetach]);
    const orderedButtons = useMemo(() => {
        if (!activeId) return markerButtons;
        const index = markerButtons.findIndex(({ key }) => key === activeId);
        if (index < 0) return markerButtons;
        // Keep the active marker first in the native tab order without rebuilding button props.
        const buttons = markerButtons.slice();
        const [button] = buttons.splice(index, 1);
        buttons.unshift(cloneElement(button, { 'data-active': true }));
        return buttons;
    }, [markerButtons, activeId]);

    const selectLabel = (floorId: number, position?: Position) => {
        if (!scene) return;
        const tier = tierById.get(floorId) || null;
        selectFloor(tier);
        scene.focus(tier, tier === null ? undefined : floorId);
        if (position) {
            if (tier === null) scene.focusPlace(position);
            else scene.locate(position);
        }
    };

    const problem = error ?? graphicsError;
    return <div id="map" ref={fontOwner} className={styles.map} inert={navigating} onContextMenu={(event) => event.preventDefault()}
        data-selected-floor={floor ?? ''} data-active-region={region?.subregion}
        data-active-level={region?.level} data-layer-compact={compact || undefined}>
        <div className={styles.viewport}>
            <div className={styles.stage}>
                <div className={styles.canvas} ref={host} />
                <div key={region?.level} ref={overlay} className={styles.annotations}>
                    {orderedButtons}
                    {floorLabels.map((item) => <span key={item.id} data-anchor={'floor-' + item.id}
                        className={styles.labelAnchor}>
                        <button type="button" className={classNames(labelStyles.innerSite, styles.labelTarget)}
                            onClick={() => selectLabel(item.id)}>
                            <RubyText text={localName(item.names, locale)} />
                        </button>
                    </span>)}
                    {labels.map((label) => <span key={label.id} data-anchor={'label-' + label.id}
                        className={styles.labelAnchor}>
                        <button type="button" className={classNames(labelStyles.innerSite, styles.labelTarget)}
                            onClick={() => selectLabel(label.floor, label.position)}>
                            <RubyText text={labelText(label)} />
                        </button>
                    </span>)}
                    {portals.map((portal) => <span key={portal.id} data-anchor={'portal-' + portal.id} data-active="true"
                        className={styles.labelAnchor}>
                        <PortalButton text={portalText(portal)} data-portal-target={portal.target}
                            onClick={() => onTravel({ regionKey: portal.regionKey, level: portal.target, subregion: portal.subregion,
                                departure: portal.position, arrival: portal.arrival })} />
                    </span>)}
                </div>
                {(!region || problem) && <div className={styles.status} role={problem ? 'alert' : 'status'}>
                    {problem ? loadFailed : tUI('common.loading')}
                    {(error || graphicsError) && <SquareButton onClick={error ? retry : retryGraphics}>{retryLabel}</SquareButton>}
                </div>}
            </div>
        </div>
    </div>;
}
