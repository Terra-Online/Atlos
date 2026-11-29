import { cloneElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { SquareButton } from '@/component/button/button';
import { getLoadedSubregionMarkers } from '@/data/marker';
import { findBehaviorForMarker } from '@/data/marker/behavior';
import { SUBREGION_DICT } from '@/data/map';
import { mapRegionKeyToLocaleCode } from '@/data/map/label/placeIndex';
import { useLocale, useTranslateGame, useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { RubyText } from '@/locale/RubyText';
import { useDevice } from '@/platform/device';
import { useTheme } from '@/platform/useTheme';
import { activateMarker, MARKER_ICON_DICT } from '@/services/map/core/marker/markerRenderer';
import { MarkerPainter, type MarkerArt, type Sprite } from '@/services/map/core/canvas/canvasMarkerPaint';
import { MarkerMotionPool, type MarkerMotion } from '@/services/map/core/canvas/canvasMarkerMotion';
import { readMarkerStyles } from '@/services/map/core/canvas/canvasMarkerStyle';
import { getLayerByTier } from '@/store/layer';
import { openMapPoint, registerSurfacePointNavigation, type SharedPointTarget } from '@/services/map/navigation';
import { getSubregionName } from '@/services/map/subregionLabel';
import { useDisplayedPointProgress } from '@/store/guideProgress';
import { useMarkerStore } from '@/store/marker';
import useViewState, { type LayerView } from '@/store/viewState';
import { useHideCompletedMarkers, useTriggerlabelName, useUiPrefsStore } from '@/store/uiPrefs';
import { localName, type Destination, type Portal, type Position, type Region } from './region';
import { elevationMatchesAnchor, resolveElevationSlice } from './elevationCursor';
import { createScene, type MapScene, type RegionView } from './scene';
import type { TrackerSample, TrackerView } from './trackerCamera';
import { createSpatialBehaviorScene } from './behaviorScene';
import { createMarkerOcclusion, markerBounds } from './annotationLayout';
import { PortalButton } from './PortalButton';
import { portalArrowSize } from './portalArrow';
import styles from './layers.module.scss';
import labelStyles from '@/pages/map/Label.module.scss';

const previewPulseDuration = 3500;
const markerArt = new Map<string, MarkerArt>();

export function LayersCanvas({ region, arrival, pointId, view, remembered, navigating, floor, onFloor, elevation, onElevation, onTravel,
    trackerSample, trackerView, onTrackerDetach, onSceneReady, error, retry }: {
    region?: Region;
    arrival?: Position;
    pointId?: string;
    view?: RegionView;
    remembered?: LayerView;
    navigating: boolean;
    floor: number | null;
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
    const [scene, setScene] = useState<MapScene>();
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
    const previewScene = useRef<MapScene>(undefined);
    const previewPulse = useRef<{ pointId: string; until: number }>(undefined);
    const [graphicsError, setGraphicsError] = useState<string>();
    const { isMobile } = useDevice();
    const mobile = useRef(isMobile);
    useLayoutEffect(() => { mobile.current = isMobile; }, [isMobile]);
    const locale = useLocale();
    const tGame = useTranslateGame();
    const tUI = useTranslateUI();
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
    const markerState = useRef({ activeId, completed, selected });
    useLayoutEffect(() => {
        markerState.current = { activeId, completed, selected };
        scene?.invalidateMarkers();
    }, [scene, activeId, completed, selected]);
    const mappedMarkers = useMemo(() => {
        if (!region) return [];
        return getLoadedSubregionMarkers(region.subregion).flatMap((marker) => {
            const icon = MARKER_ICON_DICT[marker.type];
            const mapped = region.points[marker.id];
            if (!icon || !mapped) return [];
            const tier = tierById.get(mapped.floor) ?? 0;
            const key = `${marker.type}:${tier}`;
            let art = markerArt.get(key);
            if (!art) {
                art = { ...icon.art, tier: tier ? getLayerByTier(tier) ?? '' : '' };
                markerArt.set(key, art);
            }
            return [{ marker, ...mapped, tier, art }];
        });
    }, [region, tierById]);
    const hiddenCompleted = hideCompleted ? completed : undefined;
    const filtered = useMemo(() => {
        const types = new Set(filter);
        return mappedMarkers.filter((item) => types.has(item.marker.type) &&
            (slice ? elevationMatchesAnchor(item, slice) : floor === null || item.tier === floor) &&
            !hiddenCompleted?.has(item.marker.id));
    }, [mappedMarkers, filter, floor, hiddenCompleted, slice]);
    const filteredIds = useMemo(() => new Set(filtered.map(({ marker }) => marker.id)), [filtered]);
    const extraMarker = activeId && !filteredIds.has(activeId)
        ? mappedMarkers.find(({ marker }) => marker.id === activeId) : undefined;
    const markers = useMemo(() => extraMarker ? [extraMarker, ...filtered] : filtered, [filtered, extraMarker]);

    useLayoutEffect(() => {
        if (!region || !host.current) return;
        let map: MapScene;
        try {
            const element = host.current;
            map = createScene(element, region, selectFloor, () => {
                if (element.closest('[data-map-ui-hidden="true"]')) return { left: 0, bottom: 0 };
                const prefs = useUiPrefsStore.getState();
                return {
                    left: !mobile.current && prefs.sidebarOpen ? Math.min(prefs.sidebarWidth, element.clientWidth * 0.55) : 0,
                    bottom: mobile.current ? element.clientHeight * ((prefs.mobileDrawerSnapIndex ?? 0) > 0 ? 0.55 : 0.09) : 0,
                };
            });
            if (remembered) map.restore(remembered);
            else if (view || arrival) map.open(arrival, view);
            const initialTracker = tracker.current;
            map.setTrackerTheme(initialTracker.dark);
            map.setTrackerView(initialTracker.view);
            map.setTrackerSample(initialTracker.sample);
            // Replace the departing canvas with a fully drawn frame, including in reduced-motion mode.
            map.paint();
        } catch (reason) {
            setGraphicsError(reason instanceof Error ? reason.message : String(reason));
            return;
        }
        setGraphicsError(undefined);
        setScene(map);
        onSceneReady(map);
        const saveView = () => {
            if (!tracker.current.view.follow) useViewState.getState().saveLayerView(map.snapshotView());
        };
        let saveTimer: ReturnType<typeof setTimeout> | undefined;
        const stopWatching = map.onViewChange(() => {
            clearTimeout(saveTimer);
            if (!tracker.current.view.follow) saveTimer = setTimeout(saveView, 250);
        });
        window.addEventListener('pagehide', saveView);
        saveView();
        return () => {
            stopWatching();
            window.removeEventListener('pagehide', saveView);
            clearTimeout(saveTimer);
            saveView();
            map.dispose();
            onSceneReady(undefined);
        };
    }, [region, arrival, view, remembered, selectFloor, onSceneReady]);
    useLayoutEffect(() => scene?.focus(floor), [scene, floor]);
    useLayoutEffect(() => scene?.setElevationSlice(slice), [scene, slice]);
    useLayoutEffect(() => scene?.setBridgeTheme(dark), [scene, dark]);
    useLayoutEffect(() => scene?.setTrackerTheme(dark), [scene, dark]);
    useLayoutEffect(() => scene?.setTrackerView(trackerView), [scene, trackerView]);
    useLayoutEffect(() => scene?.setTrackerSample(trackerSample), [scene, trackerSample]);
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
        const navigate = (target: SharedPointTarget, preview = false) => {
            if (target.regionKey !== region.regionKey || (target.subregionKey && target.subregionKey !== region.subregion)) return;
            const marker = getLoadedSubregionMarkers(region.subregion).find(({ id }) => id === target.pointId);
            const point = region.points[target.pointId];
            if (!marker || !point) return;
            if (preview && tracker.current.view.follow) return;
            if (!preview) onTrackerDetach();
            const tier = tierById.get(point.floor) || null;
            useMarkerStore.getState().setFilterKeys([marker.type], true);
            openMapPoint(marker, target.content);
            onFloor(tier);
            scene.focus(tier);
            if (preview) {
                if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                    previewPulse.current = { pointId: target.pointId, until: performance.now() + previewPulseDuration };
                }
                scene.focusPlace(point.position, true);
            } else {
                scene.locate(point.position);
            }
        };
        const unregister = registerSurfacePointNavigation(navigate);
        if (pointId && previewScene.current !== scene) {
            previewScene.current = scene;
            navigate({ regionKey: region.regionKey, subregionKey: region.subregion, pointId }, true);
        }
        return unregister;
    }, [scene, region, tierById, onFloor, onTrackerDetach, pointId]);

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

    const labels = useMemo(() => {
        if (!region || !showLabels) return [];
        return region.labels.filter((label) =>
            slice ? elevationMatchesAnchor(label, slice) : (tierById.get(label.floor) || null) === floor);
    }, [region, floor, showLabels, tierById, slice]);
    const floorLabels = useMemo(() => {
        if (!region || !showLabels) return [];
        return region.floors.filter((item) => {
            if (!localName(item.names, locale)) return false;
            if (slice) {
                if (item.id === 0) {
                    const center = scene?.floorCenter(0);
                    if (!scene || !center || center.y < scene.world([0, slice.min, 0]).y ||
                        center.y > scene.world([0, slice.max, 0]).y) return false;
                } else if (!slice.activeBatchIds.has(item.id)) return false;
            } else if (floor !== null && item.number !== floor) return false;
            // The game can reuse a place name as its floor title. Prefer its authored map anchor.
            const names = Object.entries(item.names);
            return !labels.some((label) => Object.keys(label.names).length === names.length &&
                names.every(([language, name]) => label.names[language] === name));
        });
    }, [showLabels, region, floor, locale, labels, scene, slice]);
    const portals = useMemo(() => region?.portals.filter((portal) =>
        slice ? elevationMatchesAnchor(portal, slice) : (tierById.get(portal.floor) || null) === floor,
    ) ?? [], [region, floor, tierById, slice]);
    const portalText = useCallback((portal: Portal) =>
        localName(portal.names, locale) || getSubregionName(portal.subregion, tGame), [locale, tGame]);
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
        const bearings = new Map(portals.map(({ id, bearing }) => ['portal-' + id, bearing]));
        const drawables = Array.from(layer.querySelectorAll<HTMLElement>('[data-anchor]')).flatMap((el, index) => {
            const id = el.dataset.anchor ?? '';
            const position = anchors.get(id);
            if (!position) return [];
            const marker = byId.get(el.dataset.pointId ?? '');
            const motion = motions.current.get(el) ?? motionPool.current.initial;
            const bearing = bearings.get(id);
            const arrowEl = bearing && el.querySelector<HTMLElement>(`.${styles.portalArrow}`);
            const labelEl = bearing && el.querySelector<HTMLElement>(`.${styles.portalLabel}`);
            const portal = bearing && arrowEl && labelEl
                ? { bearing, arrowEl, labelEl, arrowTransform: '', labelTransform: '' }
                : undefined;
            return [{
                el, position, entry: marker?.entry, portal, order: marker?.order ?? markers.length + index,
                pinned: el.dataset.active === 'true' && !marker, active: false,
                x: 0, y: 0, edge: 0, depth: 0, alpha: 0, bounds: { left: 0, top: 0, size: 0 },
                sprite: undefined as Sprite | undefined, motion, motionAlpha: 1, moving: false, revision: -1,
                domX: NaN, domY: NaN,
            }];
        });
        type Drawable = (typeof drawables)[number];
        const markerTargets = new Map(drawables.filter(({ entry }) => entry).map((item) => [item.el, item]));
        const targets: Drawable[] = [];
        const sprites: Drawable[] = [];
        const moving: Drawable[] = [];
        const occlude = createMarkerOcclusion();
        let keyboardDirty = false;
        let settle: ReturnType<typeof setTimeout> | undefined;
        let projection = -1, markerVersion = -1, revision = 0;
        let state = markerState.current;
        let focused: HTMLElement | undefined;
        let focusVisible: HTMLElement | undefined;
        let hovered: HTMLElement | undefined;
        let pulsingId: string | undefined;
        let now = 0;

        const positionAnchor = (item: Drawable) => {
            const visibility = item.alpha > 0 ? 'visible' : 'hidden';
            const { style } = item.el;
            if (style.visibility !== visibility) style.visibility = visibility;
            if (!item.alpha) return;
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
                const { el, alpha, depth, bounds: { left, top, size } } = item;
                const inert = alpha < 0.0125 || scene.markerTargetOccluded(left, top, size, depth);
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
            return undefined;
        };
        // Match DOM order at equal depth, where the active marker is the first tab stop.
        const backToFront = (a: Drawable, b: Drawable) => Number(a.pinned) - Number(b.pinned) ||
            b.depth - a.depth || Number(b.active) - Number(a.active) || a.order - b.order;

        const updatePlacement = (width: number, height: number, opacity: number, project: boolean) => {
            targets.length = 0;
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
            drawables.sort(backToFront);
            for (let i = drawables.length - 1; i >= 0; i -= 1) {
                const item = drawables[i];
                item.alpha = item.entry && item.edge
                    ? item.edge * occlude.add(item.bounds, item.pinned, item.edge) : item.edge;
            }
            for (let i = 0; i < drawables.length; i += 1) {
                const item = drawables[i];
                const { el, entry, portal, alpha } = item;
                if (entry) {
                    if (alpha) sprites.push(item);
                    if (alpha >= 0.0125) targets.push(item);
                    continue;
                }
                positionAnchor(item);
                const inert = alpha < 0.045;
                if (el.inert !== inert) el.inert = inert;
                const opacity = alpha === 1 ? '' : String(alpha);
                if (el.style.opacity !== opacity) el.style.opacity = opacity;
                const zIndex = String((portal ? 2 : 1) * drawables.length + i + 1);
                if (el.style.zIndex !== zIndex) el.style.zIndex = zIndex;
                if (portal && alpha > 0 && project) {
                    const { matrix, height } = scene.portalArrow(portal.bearing);
                    const arrowTransform = `matrix(${matrix.join(',')})`;
                    const offset = (height - portalArrowSize.height) / 2;
                    // Leave reduced-motion hover travel in CSS while updating the camera projection here.
                    const labelTransform = `translate3d(0, calc(${offset}px + ${Math.max(0, matrix[1])} * var(--portal-arrow-travel)), 0)`;
                    if (portal.arrowTransform !== arrowTransform) {
                        portal.arrowEl.style.transform = arrowTransform;
                        portal.arrowTransform = arrowTransform;
                    }
                    if (portal.labelTransform !== labelTransform) {
                        portal.labelEl.style.transform = labelTransform;
                        portal.labelTransform = labelTransform;
                    }
                }
            }
        };

        const updateSprite = (item: Drawable) => {
            const { el, entry, motion: previous } = item;
            const { art, tier, marker: { id } } = entry!;
            const flags = +item.pinned | (+state.completed.has(id) << 1) | (+(tier !== (floor ?? 0)) << 2)
                | (+(el === hovered) << 3) | (+(el === focusVisible) << 4) | (+(id === pulsingId) << 5);
            const motion = motionPool.current.transition(previous, flags, now, art.noFrame, false);
            if (motion !== previous) motions.current.set(el, motion);
            item.motion = motion;
            item.sprite = motion.paintActive(now) ? painter.dynamic(art, motion, now) : painter.sprite(art, motion, now);
            item.motionAlpha = motion.opacity(now);
            item.moving = motion.active(now);
            item.revision = revision;
        };
        const drawSprites: Parameters<MapScene['drawMarkerSprites']>[1] = (draw) => {
            // Three clears the framebuffer even when the marker projection and artwork are unchanged.
            for (const { el, sprite, x, y, alpha, motionAlpha, depth } of sprites) {
                draw(el, sprite!, x, y, alpha * motionAlpha, depth);
            }
        };
        const stop = scene.afterRender((time, frame) => {
            now = time;
            const markerChanged = markerVersion !== frame.markers;
            const project = projection !== frame.projection;
            let placementChanged = project;
            if (markerChanged) {
                markerVersion = frame.markers;
                state = markerState.current;
                for (const item of markerTargets.values()) {
                    const id = item.entry!.marker.id;
                    const active = id === state.activeId;
                    const pinned = active || state.selected.has(id);
                    placementChanged ||= item.pinned !== pinned || item.active !== active;
                    item.active = active;
                    item.pinned = pinned;
                }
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
            const pulse = previewPulse.current;
            const nextPulse = pulse && state.activeId === pulse.pointId && time < pulse.until ? pulse.pointId : undefined;
            const artworkChanged = markerChanged || hovered !== nextHover || pulsingId !== nextPulse;
            if (artworkChanged) revision += 1;
            hovered = nextHover;
            pulsingId = nextPulse;
            if (focused && (placementChanged || markerChanged)) positionAnchor(markerTargets.get(focused)!);

            if (placementChanged || artworkChanged) {
                moving.length = 0;
                for (const item of sprites) {
                    if (item.revision !== revision || item.moving) updateSprite(item);
                    if (item.moving) moving.push(item);
                }
            } else {
                let count = 0;
                for (let i = 0; i < moving.length; i += 1) {
                    const item = moving[i];
                    updateSprite(item);
                    if (item.moving) moving[count++] = item;
                }
                moving.length = count;
            }
            scene.drawMarkerSprites(sprites.length, drawSprites);
            if (moving.length) scene.invalidate();
        }, pick);
        return () => {
            clearTimeout(settle);
            layer.ownerDocument.removeEventListener('keydown', beforeTab, true);
            stop();
            for (const el of markerTargets.keys()) scene.releaseMarkerSprite(el);
        };
    }, [scene, markers, labels, floorLabels, portals, floor]);

    const markerTypes = useMemo(() => Array.from(new Set(markers.map(({ marker }) => marker.type))), [markers]);
    // Compare the translated catalog values so a late locale load updates the cached buttons.
    const markerLabels = JSON.stringify(markerTypes.map((type) => tGame('markerType.key.' + type) || type));
    const markerButtons = useMemo(() => {
        const names: string[] = JSON.parse(markerLabels);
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

    const problem = error ?? graphicsError;
    return <div id="map" ref={fontOwner} className={styles.map} inert={navigating} onContextMenu={(event) => event.preventDefault()}
        data-selected-floor={floor ?? ''} data-active-region={region?.subregion}
        data-active-level={region?.level}>
        <div className={styles.viewport}>
            <div className={styles.stage}>
                <div className={styles.canvas} ref={host} />
                <div ref={overlay} className={styles.annotations}>
                    {orderedButtons}
                    {floorLabels.map((item) => <span key={item.id} data-anchor={'floor-' + item.id}
                        className={styles.labelAnchor}>
                        <span className={classNames(labelStyles.innerSite, styles.labelTarget)} aria-hidden="true">
                            <RubyText text={localName(item.names, locale)} />
                        </span>
                    </span>)}
                    {labels.map((label) => <span key={label.id} data-anchor={'label-' + label.id}
                        className={styles.labelAnchor}>
                        <span className={classNames(labelStyles.innerSite, styles.labelTarget)} aria-hidden="true">
                            <RubyText text={labelText(label)} />
                        </span>
                    </span>)}
                    {portals.map((portal) => <span key={portal.id} data-anchor={'portal-' + portal.id} data-active="true"
                        className={styles.labelAnchor}>
                        <PortalButton text={portalText(portal)} data-portal-target={portal.target}
                            onClick={() => onTravel({ regionKey: portal.regionKey, level: portal.target, subregion: portal.subregion,
                                departure: portal.position, arrival: portal.arrival })} />
                    </span>)}
                </div>
                {(!region || problem) && <div className={styles.status} role={problem ? 'alert' : 'status'}>
                    {problem ?? tUI('common.loading')}
                    {error && <SquareButton onClick={retry}>{locale.startsWith('zh-') ? '重试' : 'Retry'}</SquareButton>}
                </div>}
            </div>
        </div>
    </div>;
}
