import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import classNames from 'classnames';
import { useReducedMotion } from 'motion/react';
import { SquareButton } from '@/component/button/button';
import { getLoadedSubregionMarkers, MARKER_TYPE_DICT } from '@/data/marker';
import { SUBREGION_DICT } from '@/data/map';
import { mapRegionKeyToLocaleCode } from '@/data/map/label/placeIndex';
import { useLocale, useTranslateGame, useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { useDevice } from '@/platform/device';
import { MARKER_ICON_DICT } from '@/services/map/core/marker/markerRenderer';
import { clusterMaxZoom, clusterRadius, createClusterArt } from '@/services/map/core/marker/markerIcon';
import { MarkerPainter } from '@/services/map/core/canvas/canvasMarkerPaint';
import { MarkerMotion } from '@/services/map/core/canvas/canvasMarkerMotion';
import { readMarkerStyles } from '@/services/map/core/canvas/canvasMarkerStyle';
import { getLayerByTier } from '@/store/layer';
import { createTrackerIcon } from '@/services/map/locatorMarker';
import { openMapPoint, registerSurfacePointNavigation } from '@/services/map/navigation';
import { getSubregionLabel } from '@/services/map/subregionLabel';
import { useDisplayedPointProgress } from '@/store/guideProgress';
import { useMarkerStore } from '@/store/marker';
import { LOCATOR_RETURN_CURRENT_EVENT, useLocatorStore } from '@/store/locator';
import { useHideCompletedMarkers, useMobileDrawerSnapIndex, useTriggerCluster, useTriggerlabelName, useUiPrefsStore } from '@/store/uiPrefs';
import { connectionKinds, localName, visibleConnections, type Destination, type Portal, type Position, type Region } from './region';
import { createScene, type MapScene, type RegionView } from './scene';
import { elevationGradient } from './elevation';
import { facilityStyle } from './facilityStyle';
import { createClusterLayout, createMarkerOcclusion } from './annotationLayout';
import { createClusterMotion, type ClusterVisual } from './clusterMotion';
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

export function LayersCanvas({ region, arrival, view, navigating, floor, onFloor, onTravel, onSceneReady, error, retry }: {
    region?: Region;
    arrival?: Position;
    view?: RegionView;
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
    const markerCanvas = useRef<HTMLCanvasElement>(null);
    const painterRef = useRef<MarkerPainter>(null);
    const motions = useRef(new WeakMap<ClusterVisual, MarkerMotion>());
    const clusterLayout = useMemo(() => createClusterLayout(clusterRadius), [region]);
    const clusterMotion = useMemo(() => createClusterMotion(), [region]);
    const clusterTargets = useRef(new Map<string, Position>());
    const [scene, setScene] = useState<MapScene>();
    const [graphicsError, setGraphicsError] = useState<string>();
    const reducedMotion = useReducedMotion();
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
    const clusterEnabled = useTriggerCluster();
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
            return [{ marker, position, tier, completed: completed.has(marker.id), selected: selected.has(marker.id),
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
            if (view || arrival) map.open(arrival, view);
            // Replace the departing canvas with a fully drawn frame, including in reduced-motion mode.
            map.paint();
        } catch (reason) {
            setGraphicsError(reason instanceof Error ? reason.message : String(reason));
            return;
        }
        setGraphicsError(undefined);
        setScene(map);
        onSceneReady(map);
        return () => {
            map.dispose();
            onSceneReady(undefined);
        };
    }, [region, arrival, view, onFloor, onSceneReady]);
    useLayoutEffect(() => scene?.focus(floor), [scene, floor]);
    useLayoutEffect(() => {
        if (!scene || !overlay.current) return;
        const painter = new MarkerPainter(Math.ceil(devicePixelRatio), scene.invalidate);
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
            scene.locate(trackPosition, true);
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
            scene.locate(point.position, true);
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
        localName(portal.names, locale) || getSubregionLabel(portal.subregion, tGame), [locale, tGame]);
    const subregionCode = region && SUBREGION_DICT[region.subregion]?.name;
    const regionCode = mapRegionKeyToLocaleCode(region?.regionKey);
    const sitePath = subregionCode ? 'sub.' + subregionCode + '.site.' : 'sub.site.';
    const labelText = useCallback((label: Region['labels'][number]) =>
        (label.site && regionCode && tGame('region.' + regionCode + '.' + sitePath + label.site))
            || localName(label.names, locale), [tGame, locale, regionCode, sitePath]);
    const placeText = floorLabels.map((label) => localName(label.names, locale)).join('') + labels.map(labelText).join('');
    const legendText = region ? legendItems.map(({ label }) => label).join('') +
        elevationLabel + region.elevation.join(' m ') + ' m' : '';
    const portalAndLegendText = portals.map(portalText).join('') + legendText;
    const fontOwner = useFontRegion(useMemo(() => [
        { faces: ['h', 'r'], text: placeText, localized: 'game' },
        { faces: locale === 'ja-JP' ? ['m'] : ['h'], text: portalAndLegendText, localized: 'game' },
    ], [placeText, portalAndLegendText, locale]));
    const attachTracker = useCallback((element: HTMLSpanElement | null) => {
        if (element) element.replaceChildren(createTrackerIcon().createIcon());
    }, []);
    useLayoutEffect(() => {
        const layer = overlay.current;
        const canvas = markerCanvas.current;
        const painter = painterRef.current;
        const context = canvas?.getContext('2d');
        if (!layer || !scene || !canvas || !painter || !context) return;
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
        const elements = [...layer.querySelectorAll<HTMLElement>('[data-anchor]')].flatMap((el) => {
            const id = el.dataset.anchor ?? '';
            const position = anchors.get(id);
            if (!position) return [];
            const entry = byId.get(el.dataset.pointId ?? '');
            const label = entry ? tGame('markerType.key.' + entry.marker.type) || entry.marker.type : '';
            return [{ el, id, position, entry, label, pinned: el.dataset.active === 'true' || Boolean(entry?.selected) }];
        });
        const roster = elements.filter(({ entry }) => entry).map(({ id, pinned }) => id + (pinned ? '!' : '')).join('|');
        const markerPositions = new Map(markers.map(({ marker, position }) => ['point-' + marker.id, position]));
        const clusterArt = new Map<string, ReturnType<typeof createClusterArt>>();
        return scene.afterRender((now, revision, opacity) => {
            layer.style.opacity = opacity === 1 ? '' : String(opacity);
            if (opacity === 0) return;
            const width = layer.clientWidth, height = layer.clientHeight;
            const ratio = Math.max(1, Math.min(devicePixelRatio, 2));
            if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
                canvas.width = Math.round(width * ratio);
                canvas.height = Math.round(height * ratio);
            }
            context.setTransform(ratio, 0, 0, ratio, 0, 0);
            context.clearRect(0, 0, width, height);
            const project = (position: (typeof elements)[number]['position']) => {
                const p = scene.project(position);
                const x = (p.x + 1) * width / 2, y = (1 - p.y) * height / 2;
                const edge = Math.abs(p.z) <= 1
                    ? Math.max(0, Math.min(1, Math.min(x, width - x, y, height - y) / 18)) : 0;
                return { x, y, edge, depth: p.z * scene.depthScale };
            };
            const candidates = elements.map((item) => ({ ...item, ...project(item.position) }));
            const layout = clusterLayout.update(candidates.flatMap((item) =>
                item.entry && item.edge ? [{ ...item, type: item.entry.marker.type, tier: item.entry.tier }] : [],
            ), roster, clusterEnabled, scene.zoom.getZoom() < clusterMaxZoom, revision, now);
            const { poses, pending } = clusterMotion.update(layout.membership, markerPositions, roster, now, !reducedMotion);
            const byAnchor = new Map(candidates.map((item) => [item.id, item]));
            clusterTargets.current.clear();
            for (const id of layout.membership.members) {
                const el = byAnchor.get(id)?.el;
                if (!el) continue;
                el.style.visibility = 'hidden';
                el.inert = true;
                delete el.dataset.clusterSize;
            }
            const drawables: (typeof candidates[number] & {
                visual?: ClusterVisual; opacity?: number; exiting?: boolean;
            })[] = candidates.filter((item) => !item.entry);
            for (const { visual, position, opacity, exiting } of poses) {
                const { id, members, center } = visual;
                const item = byAnchor.get(id);
                if (!item?.entry) continue;
                const projected = position === item.entry.position ? item : { ...item, ...project(scene.world(position)) };
                drawables.push({ ...projected, visual, opacity, exiting });
                if (!exiting && members.length > 1) clusterTargets.current.set(item.entry.marker.id, center);
            }

            // Render back to front and put the corresponding hit targets in the
            // same order. A selected point stays readable and clickable on top.
            drawables.sort((a, b) => Number(a.pinned) - Number(b.pinned) || b.depth - a.depth);
            const occlude = createMarkerOcclusion();
            const alphas = new Array<number>(drawables.length);
            for (let i = drawables.length - 1; i >= 0; i -= 1) {
                const { entry, x, y, edge, pinned, visual, opacity = 1, exiting } = drawables[i];
                const alpha = opacity * edge;
                const noFrame = visual && visual.members.length > 1 && entry
                    ? Boolean(MARKER_TYPE_DICT[entry.marker.type].noFrame) : entry?.art.noFrame;
                alphas[i] = entry && alpha ? alpha * occlude(x, y, Boolean(noFrame), pinned, alpha, exiting) : alpha;
            }
            for (const [i, { el, id, entry, label, x, y, visual, exiting }] of drawables.entries()) {
                const count = visual && visual.members.length > 1 ? visual.members.length : undefined;
                const alpha = alphas[i];
                if (!exiting) {
                    el.style.visibility = alpha > 0 ? 'visible' : 'hidden';
                    if (alpha > 0) el.style.transform = 'translate(' + x + 'px,' + y + 'px)';
                    el.inert = alpha < (entry ? 0.0125 : 0.045);
                }
                if (!entry || !visual) {
                    el.style.opacity = String(alpha);
                    el.style.zIndex = String((id.startsWith('portal-') ? 2 : 1) * drawables.length + i + 1);
                    continue;
                }
                if (!exiting) {
                    if (count && alpha) el.dataset.clusterSize = String(count);
                    else delete el.dataset.clusterSize;
                    el.style.zIndex = String(i + 1);
                }
                if (!alpha) continue;
                let art = entry.art;
                if (count) {
                    const key = entry.marker.type + ':' + count;
                    art = clusterArt.get(key) ?? createClusterArt(MARKER_TYPE_DICT[entry.marker.type], count);
                    if (!clusterArt.has(key)) clusterArt.set(key, art);
                }
                if (!exiting) {
                    el.setAttribute('aria-label', count ? `${label} ×${count}` : label);
                    el.classList.toggle(styles.noFrame, art.noFrame);
                }
                let motion = motions.current.get(visual);
                if (!motion) {
                    motion = new MarkerMotion();
                    motions.current.set(visual, motion);
                }
                const state = {
                    selected: entry.selected || entry.isActive, checked: !count && entry.completed, offLayer: !count && entry.offLayer,
                    hover: exiting ? Boolean(motion.state?.hover) : el.matches(':hover'),
                    focus: exiting ? Boolean(motion.state?.focus) : el.matches(':focus-visible'),
                    pulsing: false, appearing: false, disappearing: false,
                };
                if (!motion.state || Object.keys(state).some((key) => {
                    const name = key as keyof typeof state;
                    return motion.state?.[name] !== state[name];
                })) motion.set(state, now, art.noFrame, Boolean(count));
                const sprite = motion.paintActive(now)
                    ? painter.dynamic(art, motion, now) : painter.sprite(art, motion, now);
                context.globalAlpha = alpha * motion.opacity(now);
                context.drawImage(sprite.canvas, x + sprite.x, y + sprite.y, sprite.width, sprite.height);
                if (motion.active(now)) scene.invalidate();
            }
            context.globalAlpha = 1;
            if (pending || layout.pending) scene.invalidate();
        });
    }, [scene, markers, labels, floorLabels, portals, trackPosition, clusterLayout, clusterMotion, clusterEnabled, reducedMotion, tGame]);

    const selectLabel = (floorId: number, position?: Position) => {
        if (!scene) return;
        const tier = tierById.get(floorId) || null;
        onFloor(tier);
        scene.focus(tier, tier === null ? undefined : floorId);
        if (position) scene.locate(position, true);
    };

    const problem = error ?? graphicsError;
    return <div id="map" ref={fontOwner} className={styles.map} inert={navigating}
        data-selected-floor={floor ?? ''} data-active-region={region?.subregion}
        data-active-level={region?.level}>
        <div className={styles.viewport}>
            <div className={styles.stage}>
                <div className={styles.canvas} ref={host} />
                <div className={styles.annotations} ref={overlay}>
                    <canvas className={styles.markerCanvas} ref={markerCanvas} aria-hidden="true" />
                    {markers.slice().sort((a, b) => Number(b.isActive) - Number(a.isActive)).map(({ marker, art, isActive }) =>
                        <button type="button" key={marker.id} data-anchor={'point-' + marker.id}
                            data-point-id={marker.id} data-active={isActive}
                            className={classNames(styles.markerTarget, art.noFrame && styles.noFrame)}
                            aria-label={tGame('markerType.key.' + marker.type) || marker.type}
                            onPointerEnter={scene?.invalidate} onPointerLeave={scene?.invalidate}
                            onFocus={scene?.invalidate} onBlur={scene?.invalidate}
                            onClick={() => {
                                const target = clusterTargets.current.get(marker.id);
                                if (target && scene) scene.expandCluster(target, clusterMaxZoom);
                                else openMapPoint(marker);
                            }} />,
                    )}
                    {floorLabels.map((item) => <span key={item.id} data-anchor={'floor-' + item.id}
                        className={styles.labelAnchor}>
                        <button type="button" className={classNames(labelStyles.innerSite, styles.labelTarget)}
                            onClick={() => selectLabel(item.id)}>{localName(item.names, locale)}</button>
                    </span>)}
                    {labels.map((label) => <span key={label.id} data-anchor={'label-' + label.id}
                        className={styles.labelAnchor}>
                        <button type="button" className={classNames(labelStyles.innerSite, styles.labelTarget)}
                            onClick={() => selectLabel(label.floor, label.position)}>{labelText(label)}</button>
                    </span>)}
                    {portals.map((portal) => <span key={portal.id} data-anchor={'portal-' + portal.id} data-active="true"
                        className={styles.labelAnchor}>
                        <button type="button" className={styles.portalTarget} data-portal-target={portal.target}
                            style={{
                                '--portal-direction': Math.atan2(-portal.bearing[1], portal.bearing[0]) + 'rad',
                                '--portal-arrow-height': Math.max(24, 42 * Math.abs(portal.bearing[1]) + 16 * Math.abs(portal.bearing[0])) + 'px',
                            } as CSSProperties}
                            onClick={() => onTravel({ regionKey: portal.regionKey, level: portal.target, subregion: portal.subregion,
                                departure: portal.position, arrival: portal.arrival })}>
                            <span className={styles.portalArrowSlot} aria-hidden="true">
                                <span className={styles.portalArrow}><i /><i /><i /></span>
                            </span>
                            <span className={styles.portalLabel}><span>{portalText(portal)}</span></span>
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
