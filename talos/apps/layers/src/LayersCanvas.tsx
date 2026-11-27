import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import classNames from 'classnames';
import { SquareButton } from '@/component/button/button';
import { getLoadedSubregionMarkers } from '@/data/marker';
import { SUBREGION_DICT } from '@/data/map';
import { mapRegionKeyToLocaleCode } from '@/data/map/label/placeIndex';
import { useLocale, useTranslateGame, useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { RubyText } from '@/locale/RubyText';
import { useDevice } from '@/platform/device';
import { activateMarker, MARKER_ICON_DICT } from '@/services/map/core/marker/markerRenderer';
import { MarkerPainter } from '@/services/map/core/canvas/canvasMarkerPaint';
import { MarkerMotion } from '@/services/map/core/canvas/canvasMarkerMotion';
import { readMarkerStyles } from '@/services/map/core/canvas/canvasMarkerStyle';
import { getLayerByTier } from '@/store/layer';
import { createTrackerIcon } from '@/services/map/locatorMarker';
import { openMapPoint, registerSurfacePointNavigation } from '@/services/map/navigation';
import { getSubregionName } from '@/services/map/subregionLabel';
import { useDisplayedPointProgress } from '@/store/guideProgress';
import { useMarkerStore } from '@/store/marker';
import { LOCATOR_RETURN_CURRENT_EVENT, useLocatorStore } from '@/store/locator';
import useViewState, { type LayerView } from '@/store/viewState';
import { useHideCompletedMarkers, useMobileDrawerSnapIndex, useTriggerlabelName, useUiPrefsStore } from '@/store/uiPrefs';
import { connectionKinds, localName, visibleConnections, type Destination, type Portal, type Position, type Region } from './region';
import { createScene, type MapScene, type RegionView } from './scene';
import { elevationGradient } from './elevation';
import { facilityStyle } from './facilityStyle';
import { createMarkerOcclusion, markerBounds } from './annotationLayout';
import { portalArrowSize } from './portalArrow';
import styles from './layers.module.scss';
import labelStyles from '@/pages/map/Label.module.scss';

const legendGameKeys = {
    rope: 'markerType.key.rope',
    lift: 'markerType.key.elevator',
    launch: 'markerType.key.boing_mushroom',
    jumpMachine: 'markerType.key.bounce_device',
};
const elevationLabels: Partial<Record<string, string>> = {
    'zh-CN': '海拔', 'zh-HK': '海拔', 'zh-TW': '海拔', 'ja-JP': '標高',
};

export function LayersCanvas({ region, arrival, view, remembered, navigating, floor, onFloor, onTravel, onSceneReady, error, retry }: {
    region?: Region;
    arrival?: Position;
    view?: RegionView;
    remembered?: LayerView;
    navigating: boolean;
    floor: number | null;
    onFloor: (id: number | null) => void;
    onTravel: (target: Destination) => void;
    onSceneReady: (scene: MapScene | undefined) => void;
    error?: string;
    retry: () => void;
}) {
    const host = useRef<HTMLDivElement>(null);
    const overlay = useRef<HTMLDivElement>(null);
    const painterRef = useRef<MarkerPainter>(null);
    const motions = useRef(new WeakMap<HTMLElement, MarkerMotion>());
    const [scene, setScene] = useState<MapScene>();
    const [graphicsError, setGraphicsError] = useState<string>();
    const { isMobile } = useDevice();
    const mobile = useRef(isMobile);
    useLayoutEffect(() => { mobile.current = isMobile; }, [isMobile]);
    const drawerSnap = useMobileDrawerSnapIndex();
    const locale = useLocale();
    const elevationLabel = elevationLabels[locale] ?? 'Elevation';
    const tGame = useTranslateGame();
    const tUI = useTranslateUI();
    const filter = useMarkerStore((s) => s.filter);
    const active = useMarkerStore((s) => s.currentActivePoint);
    const selectedPoints = useMarkerStore((s) => s.selectedPoints);
    const temporaryPoints = useMarkerStore((s) => s.temporarySelectedPoints);
    const progress = useDisplayedPointProgress();
    const hideCompleted = useHideCompletedMarkers();
    const showLabels = useTriggerlabelName();
    const tracker = useLocatorStore((s) => s.lastPosition);
    const trackerMode = useLocatorStore((s) => s.viewMode);
    const trackPosition = useMemo((): Position | null => tracker && region
        && tracker.subregionKey === region.subregion && trackerMode !== 'off'
        ? [tracker.gameX, tracker.gameY, tracker.gameZ] : null, [tracker, trackerMode, region]);
    const tierById = useMemo(() => new Map(region?.floors.map(({ id, number }) => [id, number])), [region]);
    const { legendKinds, mushroomTracks } = useMemo(() => {
        const connections = visibleConnections(region?.connections ?? [], floor, tierById);
        const visible = new Set(connections.map(({ kind }) => kind));
        return {
            legendKinds: connectionKinds.filter((kind) => visible.has(kind)),
            mushroomTracks: connections.some(({ kind, positions }) => kind === 'launch' && positions.length === 2),
        };
    }, [region, floor, tierById]);
    const legendItems = legendKinds.map((kind) => ({ kind, label: tGame(legendGameKeys[kind]) }));
    const markers = useMemo(() => {
        if (!region) return [];
        const types = new Set(filter);
        const completed = new Set(progress);
        const selected = new Set([...selectedPoints, ...temporaryPoints]);
        return getLoadedSubregionMarkers(region.subregion).flatMap((marker) => {
            const icon = MARKER_ICON_DICT[marker.type];
            const isActive = marker.id === active?.id;
            if (!icon || (!isActive && !types.has(marker.type)) || (!isActive && hideCompleted && completed.has(marker.id))) return [];
            const mapped = region.points[marker.id];
            if (!mapped) return [];
            const tier = tierById.get(mapped.floor) ?? 0;
            if (floor !== null && tier !== floor && !isActive) return [];
            const position = mapped.position;
            const art = { ...icon.art, tier: tier ? getLayerByTier(tier) ?? '' : '' };
            return [{ marker, position, completed: completed.has(marker.id), selected: selected.has(marker.id),
                isActive, offLayer: tier !== (floor ?? 0), art }];
        });
    }, [region, filter, progress, active?.id, hideCompleted, floor, tierById, selectedPoints, temporaryPoints]);

    useLayoutEffect(() => {
        if (!region || !host.current) return;
        let map: MapScene;
        try {
            const element = host.current;
            map = createScene(element, region, onFloor, () => {
                if (element.closest('[data-map-ui-hidden="true"]')) return { left: 0, bottom: 0 };
                const prefs = useUiPrefsStore.getState();
                return {
                    left: !mobile.current && prefs.sidebarOpen ? Math.min(prefs.sidebarWidth, element.clientWidth * 0.55) : 0,
                    bottom: mobile.current ? element.clientHeight * ((prefs.mobileDrawerSnapIndex ?? 0) > 0 ? 0.55 : 0.09) : 0,
                };
            });
            if (remembered) map.restore(remembered);
            else if (view || arrival) map.open(arrival, view);
            // Replace the departing canvas with a fully drawn frame, including in reduced-motion mode.
            map.paint();
        } catch (reason) {
            setGraphicsError(reason instanceof Error ? reason.message : String(reason));
            return;
        }
        setGraphicsError(undefined);
        setScene(map);
        onSceneReady(map);
        const saveView = () => useViewState.getState().saveLayerView(map.snapshotView());
        let saveTimer: ReturnType<typeof setTimeout> | undefined;
        const stopWatching = map.onViewChange(() => {
            clearTimeout(saveTimer);
            saveTimer = setTimeout(saveView, 250);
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
    }, [region, arrival, view, remembered, onFloor, onSceneReady]);
    useLayoutEffect(() => scene?.focus(floor), [scene, floor]);
    useEffect(() => {
        const doc = host.current?.ownerDocument;
        if (!doc || floor === null || navigating) return;
        const leaveFloor = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return;
            const target = event.target;
            if (target instanceof HTMLElement &&
                (target.isContentEditable || target.matches('input, textarea, select'))) return;
            onFloor(null);
        };
        doc.addEventListener('keydown', leaveFloor);
        return () => doc.removeEventListener('keydown', leaveFloor);
    }, [floor, navigating, onFloor]);
    useLayoutEffect(() => {
        if (!scene || !overlay.current) return;
        const painter = new MarkerPainter(Math.ceil(devicePixelRatio), scene.invalidate, undefined, true);
        painterRef.current = painter;
        readMarkerStyles(painter, overlay.current);
        const fonts = overlay.current.ownerDocument.fonts;
        const updateFonts = () => { painter.fontVersion += 1; scene.invalidate(); };
        fonts?.addEventListener('loadingdone', updateFonts);
        return () => {
            fonts?.removeEventListener('loadingdone', updateFonts);
            painter.dispose();
            painterRef.current = null;
        };
    }, [scene]);
    useEffect(() => {
        if (!scene) return;
        const focusLocator = () => {
            if (!trackPosition) return;
            useLocatorStore.getState().setViewMode('tracking');
            scene.locate(trackPosition);
        };
        window.addEventListener(LOCATOR_RETURN_CURRENT_EVENT, focusLocator);
        return () => window.removeEventListener(LOCATOR_RETURN_CURRENT_EVENT, focusLocator);
    }, [scene, trackPosition]);
    useEffect(() => {
        if (!scene || !region) return;
        return registerSurfacePointNavigation((target) => {
            if (target.regionKey !== region.regionKey || (target.subregionKey && target.subregionKey !== region.subregion)) return;
            const marker = getLoadedSubregionMarkers(region.subregion).find(({ id }) => id === target.pointId);
            const point = region.points[target.pointId];
            if (!marker || !point) return;
            const tier = tierById.get(point.floor) || null;
            useMarkerStore.getState().setFilterKeys([marker.type], true);
            openMapPoint(marker, target.content);
            onFloor(tier);
            scene.focus(tier);
            scene.locate(point.position);
        });
    }, [scene, region, tierById, onFloor]);

    const labels = useMemo(() => {
        if (!region || !showLabels) return [];
        return region.labels.filter((label) => (tierById.get(label.floor) || null) === floor);
    }, [region, floor, showLabels, tierById]);
    const floorLabels = useMemo(() => showLabels ? region?.floors.filter((item) =>
        (floor === null || item.number === floor) && localName(item.names, locale),
    ) ?? [] : [], [showLabels, region, floor, locale]);
    const portals = useMemo(() => region?.portals.filter((portal) =>
        (tierById.get(portal.floor) || null) === floor,
    ) ?? [], [region, floor, tierById]);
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
    const legendText = region ? legendItems.map(({ label }) => label).join('') +
        elevationLabel + region.elevation.join(' m ') + ' m' : '';
    const portalAndLegendText = portals.map((portal) => rubyFontText(portalText(portal))).join('') + legendText;
    const fontOwner = useFontRegion(useMemo(() => [
        { faces: ['h', 'r'], text: placeText, localized: 'game' },
        { faces: locale === 'ja-JP' ? ['m'] : ['h'], text: portalAndLegendText, localized: 'game' },
    ], [placeText, portalAndLegendText, locale]));
    const attachTracker = useCallback((element: HTMLSpanElement | null) => {
        if (element) element.replaceChildren(createTrackerIcon().createIcon());
    }, []);
    useLayoutEffect(() => {
        const layer = overlay.current;
        const painter = painterRef.current;
        if (!layer || !scene || !painter) return;
        const anchors = new Map([
            ...floorLabels.flatMap(({ id }) => {
                const point = scene.floorCenter(id);
                return point ? [['floor-' + id, point] as const] : [];
            }),
            ...labels.map((label) => ['label-' + label.id, scene.world(label.position)] as const),
            ...portals.map((portal) => ['portal-' + portal.id, scene.world(portal.position)] as const),
            ...markers.map(({ marker, position }) => ['point-' + marker.id, scene.world([...position])] as const),
        ]);
        if (trackPosition) anchors.set('tracker', scene.world(trackPosition));
        const byId = new Map(markers.map((entry) => [entry.marker.id, entry]));
        const bearings = new Map(portals.map(({ id, bearing }) => ['portal-' + id, bearing]));
        const elements = [...layer.querySelectorAll<HTMLElement>('[data-anchor]')].flatMap((el) => {
            const id = el.dataset.anchor ?? '';
            const position = anchors.get(id);
            if (!position) return [];
            const entry = byId.get(el.dataset.pointId ?? '');
            return [{ el, position, entry, bearing: bearings.get(id),
                pinned: el.dataset.active === 'true' || Boolean(entry?.selected) }];
        });
        type Target = ReturnType<typeof markerBounds> & { el: HTMLElement; depth: number };
        let targets: Target[] = [];
        const pick = (x: number, y: number): HTMLElement | undefined => {
            for (let i = targets.length - 1; i >= 0; i -= 1) {
                const { el, left, top, size, depth } = targets[i];
                if (x >= left && x <= left + size && y >= top && y <= top + size &&
                    !scene.markerPixelOccluded(x, y, depth)) return el;
            }
            return undefined;
        };
        const stop = scene.afterRender((now, opacity) => {
            layer.style.opacity = opacity === 1 ? '' : String(opacity);
            targets = [];
            if (opacity === 0) return;
            const width = layer.clientWidth, height = layer.clientHeight;
            const drawables = elements.map((item) => {
                const p = scene.project(item.position);
                const x = (p.x + 1) * width / 2, y = (1 - p.y) * height / 2;
                const edge = Math.abs(p.z) <= 1
                    ? Math.max(0, Math.min(1, Math.min(x, width - x, y, height - y) / 18)) : 0;
                return { ...item, x, y, edge, depth: p.z };
            });

            // Render back to front and put the corresponding hit targets in the
            // same order. A selected point stays readable and clickable on top.
            drawables.sort((a, b) => Number(a.pinned) - Number(b.pinned) || b.depth - a.depth);
            const occlude = createMarkerOcclusion();
            const alphas = new Array<number>(drawables.length);
            for (let i = drawables.length - 1; i >= 0; i -= 1) {
                const { entry, x, y, edge, pinned } = drawables[i];
                alphas[i] = entry && edge ? edge * occlude(x, y, entry.art.noFrame, pinned, edge) : edge;
            }
            const sprites: { el: HTMLElement; entry: (typeof markers)[number]; x: number; y: number; alpha: number; depth: number }[] = [];
            for (const [i, { el, bearing, entry, x, y, depth }] of drawables.entries()) {
                const alpha = alphas[i];
                el.style.visibility = alpha > 0 ? 'visible' : 'hidden';
                if (alpha > 0) el.style.transform = 'translate(' + x + 'px,' + y + 'px)';
                if (!entry) {
                    el.inert = alpha < 0.045;
                    el.style.opacity = String(alpha);
                    el.style.zIndex = String((bearing ? 2 : 1) * drawables.length + i + 1);
                    if (bearing && alpha > 0) {
                        const { matrix, height } = scene.portalArrow(bearing);
                        el.style.setProperty('--portal-arrow-transform', `matrix(${matrix.join(',')})`);
                        el.style.setProperty('--portal-arrow-height', `${height}px`);
                        el.style.setProperty('--portal-arrow-down', String(Math.max(0, matrix[1])));
                    }
                    continue;
                }
                if (alpha) sprites.push({ el, entry, x, y, alpha, depth });
                if (alpha < 0.0125) {
                    el.inert = true;
                    continue;
                }
                const bounds = markerBounds(x, y, entry.art.noFrame);
                targets.push({ el, depth, ...bounds });
                const { left, top, size } = bounds;
                // Sample the button only for keyboard tab stops. Rendering and pointer picks use pixel depth.
                const cx = left + size / 2, cy = top + size / 2, radius = size * 0.32;
                el.inert = scene.markerPixelOccluded(cx, cy, depth) &&
                    scene.markerPixelOccluded(cx - radius, cy, depth) && scene.markerPixelOccluded(cx + radius, cy, depth) &&
                    scene.markerPixelOccluded(cx, cy - radius, depth) && scene.markerPixelOccluded(cx, cy + radius, depth);
            }
            const hovered = scene.hoveredMarker();
            scene.drawMarkerSprites(sprites.length, (draw) => {
                for (const { el, entry, x, y, alpha, depth } of sprites) {
                    const { art } = entry;
                    let motion = motions.current.get(el);
                    if (!motion) {
                        motion = new MarkerMotion();
                        motions.current.set(el, motion);
                    }
                    const state = {
                        selected: entry.selected || entry.isActive, checked: entry.completed, offLayer: entry.offLayer,
                        hover: el === hovered, focus: el.matches(':focus-visible'),
                        pulsing: false, appearing: false, disappearing: false,
                    };
                    if (!motion.state || Object.keys(state).some((key) => {
                        const name = key as keyof typeof state;
                        return motion.state?.[name] !== state[name];
                    })) motion.set(state, now, art.noFrame);
                    const sprite = motion.paintActive(now)
                        ? painter.dynamic(art, motion, now) : painter.sprite(art, motion, now);
                    draw(el, sprite, x, y, alpha * motion.opacity(now), depth);
                    if (motion.active(now)) scene.invalidate();
                }
            });
        }, pick);
        return () => {
            stop();
            for (const { el, entry } of elements) if (entry) scene.releaseMarkerSprite(el);
        };
    }, [scene, markers, labels, floorLabels, portals, trackPosition]);

    const selectLabel = (floorId: number, position?: Position) => {
        if (!scene) return;
        const tier = tierById.get(floorId) || null;
        onFloor(tier);
        scene.focus(tier, tier === null ? undefined : floorId);
        if (position) {
            if (tier === null) scene.focusPlace(position);
            else scene.locate(position);
        }
    };

    const problem = error ?? graphicsError;
    return <div id="map" ref={fontOwner} className={styles.map} inert={navigating}
        data-selected-floor={floor ?? ''} data-active-region={region?.subregion}
        data-active-level={region?.level}>
        <div className={styles.viewport}>
            <div className={styles.stage}>
                <div className={styles.canvas} ref={host} />
                <div className={styles.annotations} ref={overlay}>
                    {markers.slice().sort((a, b) => Number(b.isActive) - Number(a.isActive)).map(({ marker, art, isActive }) =>
                        <button type="button" key={marker.id} data-anchor={'point-' + marker.id}
                            data-point-id={marker.id} data-active={isActive}
                            className={classNames(styles.markerTarget, art.noFrame && styles.noFrame)}
                            aria-label={tGame('markerType.key.' + marker.type) || marker.type}
                            onFocus={scene?.invalidate} onBlur={scene?.invalidate}
                            onClick={() => {
                                activateMarker(marker);
                                openMapPoint(marker);
                            }} />,
                    )}
                    {floorLabels.map((item) => <span key={item.id} data-anchor={'floor-' + item.id}
                        className={styles.labelAnchor}>
                        <button type="button" className={classNames(labelStyles.innerSite, styles.labelTarget)}
                            onClick={() => selectLabel(item.id)}><RubyText text={localName(item.names, locale)} /></button>
                    </span>)}
                    {labels.map((label) => <span key={label.id} data-anchor={'label-' + label.id}
                        className={styles.labelAnchor}>
                        <button type="button" className={classNames(labelStyles.innerSite, styles.labelTarget)}
                            onClick={() => selectLabel(label.floor, label.position)}><RubyText text={labelText(label)} /></button>
                    </span>)}
                    {portals.map((portal) => <span key={portal.id} data-anchor={'portal-' + portal.id} data-active="true"
                        className={styles.labelAnchor}>
                        <button type="button" className={styles.portalTarget} data-portal-target={portal.target}
                            onClick={() => onTravel({ regionKey: portal.regionKey, level: portal.target, subregion: portal.subregion,
                                departure: portal.position, arrival: portal.arrival })}>
                            <span className={styles.portalArrowSlot} aria-hidden="true">
                                <span className={styles.portalArrow} style={portalArrowSize}><i /><i /><i /></span>
                            </span>
                            <span className={styles.portalLabel}><span><RubyText text={portalText(portal)} /></span></span>
                        </button>
                    </span>)}
                    {trackPosition && <span ref={attachTracker} data-anchor="tracker" data-active="true" className={styles.labelAnchor} />}
                </div>
                {(!region || problem) && <div className={styles.status} role={problem ? 'alert' : 'status'}>
                    {problem ?? tUI('common.loading')}
                    {error && <SquareButton onClick={retry}>{locale.startsWith('zh-') ? '重试' : 'Retry'}</SquareButton>}
                </div>}
            </div>
            {region && !problem && (!isMobile || !drawerSnap) && <aside
                className={classNames(styles.legend, isMobile && styles.mobileLegend)}>
                {legendItems.length > 0 && <ul>
                    {legendItems.map(({ kind, label }) => <li key={kind} data-kind={kind}
                        style={{ '--facility-color': facilityStyle[kind].color } as CSSProperties}>
                        <span className={styles.legendSwatch} aria-hidden="true"
                            data-dashed={kind === 'jumpMachine' || (kind === 'launch' && mushroomTracks) || undefined}
                            data-point-only={kind === 'launch' && !mushroomTracks || undefined}>
                            <i data-shape={facilityStyle[kind].shape} />
                        </span>
                        {label}
                    </li>)}
                </ul>}
                <div className={styles.elevationKey}>
                    <div className={styles.elevationRamp} style={{ backgroundImage: elevationGradient }} />
                    <div className={styles.elevationRange}>
                        <span className={styles.elevationValue}>{region.elevation[0]} m</span>
                        <span>{elevationLabel}</span>
                        <span className={styles.elevationValue}>{region.elevation[1]} m</span>
                    </div>
                </div>
            </aside>}
        </div>
    </div>;
}
