import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { preloadMapFonts } from '@/locale';
import { loadSubregionMarkers } from '@/data/marker';
import { REGION_DICT } from '@/data/map';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import { LOCATOR_RETURN_CURRENT_EVENT, useLocatorStore } from '@/store/locator';
import useViewState, { type LayerView } from '@/store/viewState';
import { LOCATOR_CONFIG_UPDATED_EVENT, readEFTrackerConf } from '@/services/endfield';
import { hasLayerPreview, writeMapHistory, type MapScope, type MapView, type PreviewMode } from '@/services/routing/mapView';
import { findLayerPointLevel, indexedLayerDestination, isLayerLevel, loadRegion, loadRegionIndex, loadRegionLandmark,
    type Destination, type FacilityKind, type Floor, type Region, type RegionIndex } from './region';
import type { ZoomMap } from '@/pages/scale/scale';
import { LayersCanvas } from './LayersCanvas';
import { MapControls } from './MapControls';
import { LayerLegend } from './LayerLegend';
import { WorldCanvas, type OverviewScene } from './WorldCanvas';
import type { WorldMode, WorldRegion } from './world';
import type { MapScene, RegionView } from './scene';
import type { TrackerSample, TrackerView } from './trackerCamera';
import { confirmsInferredDestination, resolveLocatorTarget, resolveOutdoorLocatorTarget, resolvePlanarLocatorTarget, sameDestination, sharedOutdoorScene,
    type LocatorTarget } from './locatorTarget';
import styles from './layers.module.scss';

const MemoizedMapControls = memo(MapControls);
const emptyFloors: Floor[] = [];
const emptyWorld: WorldRegion[] = [];
const preloadDial = () => { void import('./dialScene').catch(() => {}); };

type Request = Destination & { pointId?: string; rememberMode?: boolean; locator?: { exact: boolean } };

function writeLayerLocation(scope: MapScope, mode: PreviewMode) {
    useRegion.setState({
        currentRegionKey: scope.regionKey,
        currentSubregionKey: mode === 'region' ? scope.subregionKey : null,
        subregionSwitchRequest: null,
    });
    writeMapHistory('layers', { ...scope, layerMode: mode });
}

export interface LayerChrome {
    zoom?: ZoomMap;
    legend?: ReactNode;
    overview?: boolean;
    controls: (sidebarOpen: boolean) => ReactNode;
}

interface Props {
    entryScope: MapScope;
    onSelectView: (view: MapView, scope: MapScope, replace?: boolean) => void;
    onChromeChange: (chrome: LayerChrome | undefined) => void;
    resolveRegionView?: (regionKey: string) => MapView;
    onRememberMode?: (regionKey: string, mode: PreviewMode) => void;
}

export default function LayerSurface({ entryScope, onSelectView, onChromeChange, resolveRegionView, onRememberMode }: Props) {
    const initialMode = entryScope.pointId ? 'region' : entryScope.layerMode ?? 'region';
    const index = useRef<RegionIndex>(undefined);
    const [availableIndex, setAvailableIndex] = useState<RegionIndex>();
    const pendingRegion = useRef<{ scope: MapScope; replace: boolean } | undefined>(
        initialMode === 'region' ? { scope: entryScope, replace: true } : undefined);
    const [request, setRequest] = useState<Request>();
    const [current, setCurrent] = useState<{ region: Region; destination: Destination; pointId?: string; view?: RegionView; remembered?: LayerView }>();
    const [overviewLegendRegion, setOverviewLegendRegion] = useState<Region>();
    const [floor, setFloor] = useState<number | null>(null);
    const [elevation, setElevation] = useState<number | null>(null);
    const [error, setError] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [scene, setScene] = useState<MapScene>();
    const sceneRef = useRef<MapScene>(undefined);
    const [navigating, setNavigating] = useState(false);
    const [playingMechanisms, setPlayingMechanisms] = useState(false);
    const [showLandmarks, setShowLandmarks] = useState(true);
    const [worldMode, setWorldMode] = useState<WorldMode>(initialMode === 'dial' ? 'dial' : 'mesh');
    const [normalized, setNormalized] = useState(true);
    const [hiddenFacilities, setHiddenFacilities] = useState<ReadonlySet<FacilityKind>>(() => new Set());
    const [overviewRegions, setOverviewRegions] = useState<{ regionKey: string; regions: WorldRegion[] }>();
    const [hoveredArea, setHoveredArea] = useState<string>();
    const [worldRegionKey, setWorldRegionKey] = useState(initialMode === 'region' ? undefined : entryScope.regionKey);
    const worldOpen = worldRegionKey !== undefined;
    const [worldScene, setWorldScene] = useState<OverviewScene>();
    const worldRef = useRef<OverviewScene>(undefined);
    const lastPosition = useLocatorStore((state) => state.lastPosition);
    const viewMode = useLocatorStore((state) => state.viewMode);
    const [trackerConfig, setTrackerConfig] = useState(readEFTrackerConf);
    const [returnId, setReturnId] = useState(0);
    const [pendingReturn, setPendingReturn] = useState(false);
    const returnIntent = useRef(false);
    const planarRequested = useRef(false);
    const locatorDestination = useRef<Destination>(undefined);
    const adoptedRequests = useRef(new WeakMap<Request, { exact: boolean }>());
    const previousInferred = useRef<{ destination: Destination; sequence: number; confirmed: boolean }>(undefined);
    const region = current?.region;
    const { mapId, levelId, subregionKey } = lastPosition ?? {};
    const spatial = mapId !== undefined && levelId !== undefined && sharedOutdoorScene(mapId, levelId);
    // Only a shared outdoor scene needs coordinates for destination resolution.
    const lat = spatial ? lastPosition?.lat : 0;
    const lng = spatial ? lastPosition?.lng : 0;
    const location = useMemo(() => mapId !== undefined && levelId !== undefined && lat !== undefined && lng !== undefined
        ? { mapId, levelId, subregionKey, lat, lng } : undefined, [mapId, levelId, subregionKey, lat, lng]);
    const [resolved, setResolved] = useState<{ location: NonNullable<typeof location>; target: LocatorTarget }>();
    const immediate = useMemo(() => location && (resolvePlanarLocatorTarget(location) ??
        (availableIndex && resolveOutdoorLocatorTarget(location, availableIndex))), [location, availableIndex]);
    const target = immediate ?? (resolved?.location === location ? resolved?.target : undefined);
    const follow = viewMode === 'tracking' || pendingReturn;
    const syncLocator = Boolean(trackerConfig?.enabled && trackerConfig.locatorSync);
    const finishReturn = useCallback(() => {
        returnIntent.current = false;
        setPendingReturn(false);
    }, []);
    const detach = useCallback(() => {
        finishReturn();
        const store = useLocatorStore.getState();
        if (store.viewMode === 'tracking') store.setViewMode('detached');
    }, [finishReturn]);
    const locatorNavigationActive = useCallback(() => {
        const config = readEFTrackerConf();
        return Boolean(config?.enabled && (returnIntent.current ||
            (config.locatorSync && useLocatorStore.getState().viewMode === 'tracking')));
    }, []);
    const selectFloor = useCallback((next: number | null) => {
        detach();
        setElevation(null);
        setFloor(next);
    }, [detach]);
    const selectElevation = useCallback((next: number | null) => {
        detach();
        if (next !== null) setFloor(null);
        setElevation(next);
    }, [detach]);
    const handleCanvasFloor = useCallback((next: number | null) => {
        setElevation(null);
        setFloor(next);
    }, []);
    const travel = useCallback((next: Destination) => {
        detach();
        pendingRegion.current = undefined;
        setRequest({ ...next, rememberMode: true });
    }, [detach]);

    const setActiveScene = useCallback((next: MapScene | undefined) => {
        sceneRef.current = next;
        setScene(next);
    }, []);
    const setActiveWorld = useCallback((next?: OverviewScene) => {
        worldRef.current = next;
        setWorldScene(next);
    }, []);

    useEffect(() => {
        const updateConfig = () => setTrackerConfig(readEFTrackerConf());
        const returnCurrent = () => {
            returnIntent.current = true;
            setPendingReturn(true);
            setReturnId((id) => id + 1);
            setElevation(null);
            setFloor(null);
        };
        window.addEventListener(LOCATOR_CONFIG_UPDATED_EVENT, updateConfig);
        window.addEventListener(LOCATOR_RETURN_CURRENT_EVENT, returnCurrent);
        return () => {
            window.removeEventListener(LOCATOR_CONFIG_UPDATED_EVENT, updateConfig);
            window.removeEventListener(LOCATOR_RETURN_CURRENT_EVENT, returnCurrent);
        };
    }, []);

    useLayoutEffect(() => {
        if (viewMode === 'tracking') {
            setElevation(null);
            setFloor(null);
        }
        if (viewMode === 'off') finishReturn();
    }, [viewMode, finishReturn]);

    const locatorVisible = viewMode !== 'off' || pendingReturn;
    useEffect(() => {
        if (!location || !locatorVisible || spatial || immediate) return;
        const abort = new AbortController();
        void loadRegionIndex(abort.signal).then((available) =>
            resolveLocatorTarget(location, available, region, abort.signal),
        ).then((target) => {
            if (!abort.signal.aborted) setResolved({ location, target });
        }).catch(() => {
            if (!abort.signal.aborted) setResolved({ location, target: { kind: 'unresolved' } });
        });
        return () => abort.abort();
    }, [location, locatorVisible, region, attempt, spatial, immediate, returnId]);

    useLayoutEffect(() => {
        if (lastPosition !== useLocatorStore.getState().lastPosition) return;
        if (target?.kind !== 'layers') locatorDestination.current = undefined;
        if (!lastPosition || !target) return;
        let confirmed = true;
        if (target.kind === 'layers' && !target.exact) {
            const previous = previousInferred.current;
            confirmed = previous?.sequence === lastPosition.sequence && sameDestination(previous.destination, target.destination)
                ? previous.confirmed
                : confirmsInferredDestination(previous, target.destination, lastPosition.sequence);
            previousInferred.current = { destination: target.destination, sequence: lastPosition.sequence, confirmed };
        } else {
            previousInferred.current = undefined;
        }

        if ((!pendingReturn && (viewMode !== 'tracking' || !syncLocator)) || !locatorNavigationActive()) return;
        if (target.kind === 'planar') {
            if (planarRequested.current) return;
            planarRequested.current = true;
            pendingRegion.current = undefined;
            setRequest(undefined);
            useLocatorStore.getState().setPendingPlanarFocus({
                lat: lastPosition.lat, lng: lastPosition.lng,
                regionKey: target.scope.regionKey, subregionKey: target.scope.subregionKey,
            });
            finishReturn();
            onSelectView('map', target.scope, true);
            return;
        }
        if (target.kind !== 'layers') return;

        const { destination, exact } = target;
        const isLoaded = sameDestination(region, destination);
        if (!isLoaded && !confirmed) return;
        locatorDestination.current = destination;
        pendingRegion.current = undefined;
        if (worldOpen && isLoaded) {
            setWorldRegionKey(undefined);
            setElevation(null);
            setFloor(null);
            setCurrent((value) => value && { ...value, remembered: undefined, pointId: undefined });
            writeLayerLocation({ regionKey: destination.regionKey, subregionKey: destination.subregion }, 'region');
            useMarkerStore.setState({ visibleSubregionKey: destination.subregion });
        }
        if (isLoaded) {
            if (request && !sameDestination(request, destination)) {
                setRequest(undefined);
                setNavigating(false);
                setError(undefined);
            }
            if (pendingReturn) finishReturn();
        } else if (!sameDestination(request, destination)) {
            setElevation(null);
            setFloor(null);
            setRequest({ ...destination, locator: { exact } });
        } else if (request && !request.locator && !adoptedRequests.current.has(request)) {
            // Join an existing load for the same destination with locator arrival semantics.
            adoptedRequests.current.set(request, { exact });
            setElevation(null);
            setFloor(null);
        }
    }, [lastPosition, target, pendingReturn, viewMode, syncLocator, locatorNavigationActive,
        finishReturn, onSelectView, region, request, worldOpen]);

    useLayoutEffect(() => {
        if (!request || request === current?.destination || (!request.locator && !adoptedRequests.current.has(request))) return;
        const canNavigate = pendingReturn || (viewMode === 'tracking' && syncLocator);
        if (canNavigate && sameDestination(locatorDestination.current, request)) return;
        // Preserve a replacement queued by the locator effect in the same commit.
        setRequest((pending) => pending === request ? undefined : pending);
        setNavigating(false);
        setError(undefined);
        if (!current && !worldOpen && !planarRequested.current && (!canNavigate || !locatorDestination.current)) {
            pendingRegion.current = { scope: entryScope, replace: true };
            setAttempt((n) => n + 1);
        }
    }, [viewMode, syncLocator, pendingReturn, request, current, target, entryScope, worldOpen]);

    const destination = target?.kind === 'layers' ? target.destination : undefined;
    const trackerSample = useMemo<TrackerSample | null>(() => lastPosition && viewMode !== 'off' && region
        && sameDestination(region, destination) ? {
            level: region.level,
            position: [lastPosition.gameX, lastPosition.gameY, lastPosition.gameZ],
            sequence: lastPosition.sequence,
            receivedAtMs: lastPosition.receivedAtMs,
        } : null, [lastPosition, viewMode, region, destination]);
    const centerOnPosition = trackerConfig?.centerOnPosition ?? false;
    const trackerView = useMemo<TrackerView>(() => ({ follow, centerOnPosition, returnId }), [follow, centerOnPosition, returnId]);

    const openRegion = useCallback((scope: MapScope, available: RegionIndex, replace = false, pointLevel?: string) => {
        const target = indexedLayerDestination(scope, available, REGION_DICT[scope.regionKey].subregions);
        if (target) {
            const saved = replace ? useViewState.getState().getLayerView(target.subregion) : undefined;
            const level = pointLevel ?? (saved && isLayerLevel(saved.level) ? saved.level : target.level);
            setRequest({ ...target, level, pointId: pointLevel ? scope.pointId : undefined, rememberMode: !replace });
            return;
        }
        onSelectView('map', scope, replace);
    }, [onSelectView]);

    useEffect(() => {
        const abort = new AbortController();
        void loadRegionIndex(abort.signal).then(async (loaded) => {
            if (abort.signal.aborted) return;
            index.current = loaded;
            setAvailableIndex(loaded);
            const pending = pendingRegion.current;
            if (pending) {
                const pointLevel = pending.scope.pointId ? await findLayerPointLevel(pending.scope, abort.signal) : undefined;
                if (abort.signal.aborted || pendingRegion.current !== pending) return;
                pendingRegion.current = undefined;
                openRegion(pending.scope, loaded, pending.replace, pointLevel);
            }
        }).catch((reason: Error) => {
            if (!abort.signal.aborted) setError(reason.message);
        });
        return () => abort.abort();
    }, [attempt, openRegion]);

    useEffect(() => {
        if (!worldRegionKey || region || !availableIndex) return;
        const target = indexedLayerDestination(entryScope, availableIndex, REGION_DICT[worldRegionKey].subregions);
        if (!target) return;
        const abort = new AbortController();
        // The legend needs the regional metadata, but the overview renders independently.
        void loadRegion(target, abort.signal).then((loaded) => {
            if (!abort.signal.aborted) setOverviewLegendRegion(loaded);
        }).catch((reason: unknown) => {
            if (!abort.signal.aborted) console.warn('Layer legend region unavailable:', reason);
        });
        return () => abort.abort();
    }, [worldRegionKey, region, availableIndex, entryScope, attempt]);

    useEffect(() => {
        if (!request) return;
        const abort = new AbortController();
        setError(undefined);
        setNavigating(false);
        const markers = loadSubregionMarkers(request.subregion);
        void preloadMapFonts(request.regionKey).catch((reason: unknown) => console.warn('Layer map fonts unavailable:', reason));
        const prepared = worldRef.current?.readyTerrain(request.subregion);
        const locatorArrival = () => request.locator ?? adoptedRequests.current.get(request);
        const canCommitLocator = () => locatorNavigationActive() && sameDestination(locatorDestination.current, request);
        void Promise.all([loadRegion(request, abort.signal, prepared), markers]).then(async ([region, points]) => {
            if (abort.signal.aborted) return;
            let locator = locatorArrival();
            if (locator && !canCommitLocator()) return;
            const activeScene = sceneRef.current;
            const world = worldRef.current;
            let view: RegionView | undefined;
            if (world && !locator) {
                setNavigating(true);
                await world.enter(region.subregion, abort.signal);
                if (abort.signal.aborted) return;
            } else if (!locator && activeScene && activeScene.level !== region.level) {
                useViewState.getState().saveLayerView(activeScene.snapshotView());
                setNavigating(true);
                view = await activeScene.navigate(region, request, abort.signal);
                if (abort.signal.aborted) return;
            }
            locator = locatorArrival();
            if (locator && !canCommitLocator()) return;
            const saved = locator || activeScene || world || request.pointId ? undefined : useViewState.getState().getLayerView(region.subregion);
            const remembered = saved?.level === region.level ? saved.view : undefined;
            const restoredFloor = useLocatorStore.getState().viewMode !== 'tracking' && remembered
                && region.floors.some(({ number }) => number === remembered.floor)
                ? remembered.floor : null;
            useMarkerStore.setState((state) => ({
                points: points.filter(({ id }) => Boolean(region.points[id])).map(({ id }) => id),
                visibleSubregionKey: request.subregion,
                ...(state.currentActivePoint && region.points[state.currentActivePoint.id] ? {} : {
                    currentActivePoint: null, commentOpenRequest: null, imageOpenRequest: null,
                }),
            }));
            const pointId = !locator && request.pointId && Object.prototype.hasOwnProperty.call(region.points, request.pointId)
                ? request.pointId : undefined;
            if (!locator && request.rememberMode) onRememberMode?.(region.regionKey, 'region');
            writeLayerLocation({ regionKey: region.regionKey, subregionKey: region.subregion, pointId }, 'region');
            setElevation(null);
            setFloor(restoredFloor);
            setNavigating(false);
            setWorldRegionKey(undefined);
            setCurrent({ region, destination: request, pointId, view, remembered: remembered && { ...remembered, floor: restoredFloor } });
        }).catch((reason: Error) => {
            if (!abort.signal.aborted) {
                const locator = locatorArrival();
                if (locator && !canCommitLocator()) return;
                const fallback = index.current?.[request.subregion];
                if (!locator?.exact && !sceneRef.current && fallback && fallback !== request.level &&
                    reason.message.startsWith('Layer map data returned HTTP 404')) {
                    setRequest({ ...request, level: fallback, pointId: undefined });
                    return;
                }
                setNavigating(false);
                setError(reason.message);
            }
        });
        return () => abort.abort();
    }, [request, attempt, locatorNavigationActive, onRememberMode]);

    useEffect(() => {
        if (!request || !showLandmarks) return;
        const abort = new AbortController();
        // The scene joins this download once the terrain and markers are ready.
        void loadRegionLandmark(request, abort.signal).catch(() => undefined);
        return () => abort.abort();
    }, [request, attempt, showLandmarks]);

    const selectRegion = useCallback((regionKey: string, subregion?: string) => {
        detach();
        const scope = { regionKey, subregionKey: subregion ?? null };
        const view = resolveRegionView?.(regionKey) ?? (hasLayerPreview(regionKey) ? 'layers' : 'map');
        const activeRegionKey = worldRegionKey ?? region?.regionKey ?? entryScope.regionKey;
        if (view !== 'layers' || regionKey !== activeRegionKey) {
            onSelectView(view, view === 'layers' && subregion ? { ...scope, layerMode: 'region' } : scope);
            return;
        }
        if (!subregion) return;
        const available = index.current;
        if (available) {
            pendingRegion.current = undefined;
            openRegion(scope, available);
        } else {
            pendingRegion.current = { scope, replace: false };
        }
    }, [detach, entryScope.regionKey, onSelectView, openRegion, region?.regionKey, resolveRegionView, worldRegionKey]);

    useLayoutEffect(() => scene?.playMechanisms(playingMechanisms), [scene, playingMechanisms]);
    useLayoutEffect(() => scene?.showLandmarks(showLandmarks), [scene, showLandmarks]);
    useLayoutEffect(() => {
        scene?.setHiddenFacilities(hiddenFacilities);
        if (worldScene?.mode === 'mesh') worldScene.setHiddenFacilities(hiddenFacilities);
    }, [scene, worldScene, hiddenFacilities]);
    useLayoutEffect(() => {
        if (worldScene?.mode === 'mesh') worldScene.setNormalizedElevation(normalized);
    }, [worldScene, normalized]);
    const toggleFacility = useCallback((kind: FacilityKind) => {
        setHiddenFacilities((current) => {
            const next = new Set(current);
            if (next.has(kind)) next.delete(kind);
            else next.add(kind);
            return next;
        });
    }, []);
    const selectMode = useCallback((mode: PreviewMode) => {
        detach();
        const regionKey = worldRegionKey ?? region?.regionKey ?? entryScope.regionKey;
        const scope = { regionKey, subregionKey: region?.subregion ?? entryScope.subregionKey };
        onRememberMode?.(regionKey, mode);
        writeLayerLocation(scope, mode);
        useMarkerStore.setState({ visibleSubregionKey: mode === 'region' ? scope.subregionKey : null });
        if (mode !== 'region') {
            setElevation(null);
            setWorldMode(mode);
            if (worldOpen) return;
            const snapshot = sceneRef.current?.snapshotView();
            if (snapshot) setCurrent((item) => item && { ...item, remembered: snapshot.view });
        } else if (!current) {
            if (index.current) openRegion(scope, index.current, true);
            else pendingRegion.current = { scope, replace: true };
            return;
        }
        pendingRegion.current = undefined;
        setRequest(undefined);
        setError(undefined);
        setNavigating(false);
        setWorldRegionKey(mode === 'region' ? undefined : regionKey);
    }, [detach, current, region, entryScope, onRememberMode, openRegion, worldOpen, worldRegionKey]);

    const onResetView = useCallback(() => {
        detach();
        if (worldRegionKey) {
            worldRef.current?.focus(worldRegionKey);
            return;
        }
        setElevation(null);
        setFloor(null);
        sceneRef.current?.resetView();
    }, [detach, worldRegionKey]);

    const busy = Boolean(request && request !== current?.destination && !error);
    const controlRegionKey = worldRegionKey ?? region?.regionKey ?? request?.regionKey ?? entryScope.regionKey;
    const controlSubregion = worldOpen ? null : region?.subregion ?? request?.subregion ?? entryScope.subregionKey;
    const preparing = busy ? request?.regionKey ?? null : null;
    const floors = worldOpen ? emptyFloors : region?.floors ?? emptyFloors;
    const controlFloor = worldOpen ? null : floor;
    const controls = useCallback((sidebarOpen: boolean) => <MemoizedMapControls sidebarOpen={sidebarOpen}
        currentRegionKey={controlRegionKey} subregion={controlSubregion} preparing={preparing}
        floors={floors} floor={controlFloor} onFloor={selectFloor} onSelectRegion={selectRegion}
        onSelectView={onSelectView} onResetView={onResetView} />,
    [controlRegionKey, controlSubregion, preparing, floors, controlFloor, selectFloor, selectRegion, onSelectView, onResetView]);

    const legendRegion = region ?? (worldOpen ? overviewLegendRegion : undefined);
    const showLegend = Boolean(legendRegion && (worldOpen || !error));
    const overviewItems = overviewRegions?.regionKey === worldRegionKey ? overviewRegions?.regions ?? emptyWorld : emptyWorld;
    const mode = worldOpen ? worldMode : 'region';
    const overviewBusy = worldOpen && busy;
    const legend = useMemo(() => {
        if (showLegend && legendRegion) return <LayerLegend region={legendRegion} floor={floor}
            playingMechanisms={playingMechanisms} onPlayMechanisms={setPlayingMechanisms}
            showLandmarks={showLandmarks} onShowLandmarks={setShowLandmarks} mode={mode} onMode={selectMode}
            onDialIntent={mode === 'mesh' && !overviewBusy ? preloadDial : undefined}
            elevationCursor={mode === 'region' ? { value: elevation, onChange: selectElevation, onSelectFloor: selectFloor } : undefined}
            hidden={hiddenFacilities} onToggleFacility={toggleFacility}
            overview={{ busy: overviewBusy, normalized, regions: overviewItems, hovered: hoveredArea, onNormalize: setNormalized }} />;
        return undefined;
    }, [mode, selectMode, overviewBusy, showLegend, legendRegion, floor, elevation, selectElevation, selectFloor,
        playingMechanisms, showLandmarks, normalized, overviewItems, hoveredArea, hiddenFacilities, toggleFacility]);

    const zoom = worldOpen ? worldScene?.zoom : scene?.zoom;
    useLayoutEffect(() => {
        onChromeChange({ overview: worldOpen, zoom, legend, controls });
    }, [onChromeChange, worldOpen, zoom, legend, controls]);
    useLayoutEffect(() => () => onChromeChange(undefined), [onChromeChange]);

    return <div className={styles.surface}>
        {worldRegionKey ? <WorldCanvas key={worldRegionKey} mode={worldMode} regionKey={worldRegionKey}
            startRegion={current?.region.subregion ?? entryScope.subregionKey ?? undefined}
            busy={Boolean(request && !error)} error={error}
            onEnter={selectRegion} onScene={setActiveWorld} onRegions={setOverviewRegions} onHover={setHoveredArea} /> :
        <LayersCanvas key={current?.region.level} region={current?.region} arrival={current?.destination.arrival} pointId={current?.pointId}
            view={current?.view} remembered={current?.remembered} navigating={navigating} floor={floor} onFloor={handleCanvasFloor}
            elevation={elevation} onElevation={selectElevation} onTravel={travel}
            trackerSample={trackerSample} trackerView={trackerView} onTrackerDetach={detach}
            onSceneReady={setActiveScene} error={error} retry={() => setAttempt((n) => n + 1)} />}
    </div>;
}
