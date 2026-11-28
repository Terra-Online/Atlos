import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { preloadMapFonts } from '@/locale';
import { loadSubregionMarkers } from '@/data/marker';
import { REGION_DICT } from '@/data/map';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import useViewState, { type LayerView } from '@/store/viewState';
import { hasLayerPreview, writeMapHistory, type MapScope, type MapView } from '@/services/routing/mapView';
import { findLayerPointLevel, indexedLayerDestination, isLayerLevel, loadRegion, loadRegionIndex, loadRegionLandmark,
    type Destination, type FacilityKind, type Floor, type Region, type RegionIndex } from './region';
import type { ZoomMap } from '@/pages/scale/scale';
import { LayersCanvas } from './LayersCanvas';
import { MapControls } from './MapControls';
import { LayerLegend, type PreviewMode } from './LayerLegend';
import { WorldCanvas, type OverviewScene } from './WorldCanvas';
import type { WorldMode, WorldRegion } from './world';
import type { MapScene, RegionView } from './scene';
import styles from './layers.module.scss';

const MemoizedMapControls = memo(MapControls);
const emptyFloors: Floor[] = [];
const emptyWorld: WorldRegion[] = [];
const preloadDial = () => { void import('./dialScene').catch(() => {}); };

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
}

export default function LayerSurface({ entryScope, onSelectView, onChromeChange }: Props) {
    const index = useRef<RegionIndex>(undefined);
    const pendingRegion = useRef<{ scope: MapScope; replace: boolean } | undefined>({ scope: entryScope, replace: true });
    const [request, setRequest] = useState<Destination & { pointId?: string }>();
    const [current, setCurrent] = useState<{ region: Region; destination: Destination; pointId?: string; view?: RegionView; remembered?: LayerView }>();
    const [floor, setFloor] = useState<number | null>(null);
    const [error, setError] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [scene, setScene] = useState<MapScene>();
    const sceneRef = useRef<MapScene>(undefined);
    const [navigating, setNavigating] = useState(false);
    const [playingMechanisms, setPlayingMechanisms] = useState(false);
    const [showLandmarks, setShowLandmarks] = useState(true);
    const [worldMode, setWorldMode] = useState<WorldMode>('mesh');
    const [normalized, setNormalized] = useState(true);
    const [hiddenFacilities, setHiddenFacilities] = useState<ReadonlySet<FacilityKind>>(() => new Set());
    const [overviewRegions, setOverviewRegions] = useState<{ regionKey: string; regions: WorldRegion[] }>();
    const [hoveredArea, setHoveredArea] = useState<string>();
    const [worldRegionKey, setWorldRegionKey] = useState<string>();
    const worldOpen = worldRegionKey !== undefined;
    const [worldScene, setWorldScene] = useState<OverviewScene>();
    const worldRef = useRef<OverviewScene>(undefined);
    const setActiveScene = useCallback((next: MapScene | undefined) => {
        sceneRef.current = next;
        setScene(next);
    }, []);
    const setActiveWorld = useCallback((next?: OverviewScene) => {
        worldRef.current = next;
        setWorldScene(next);
    }, []);

    const openRegion = useCallback((scope: MapScope, available: RegionIndex, replace = false, pointLevel?: string) => {
        const target = indexedLayerDestination(scope, available, REGION_DICT[scope.regionKey].subregions);
        if (target) {
            const saved = replace ? useViewState.getState().getLayerView(target.subregion) : undefined;
            const level = pointLevel ?? (saved && isLayerLevel(saved.level) ? saved.level : target.level);
            setRequest({ ...target, level, pointId: pointLevel ? scope.pointId : undefined });
            return;
        }
        onSelectView('map', scope, replace);
    }, [onSelectView]);

    useEffect(() => {
        const abort = new AbortController();
        void loadRegionIndex(abort.signal).then(async (loaded) => {
            if (abort.signal.aborted) return;
            index.current = loaded;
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
        if (!request) return;
        const abort = new AbortController();
        setError(undefined);
        setNavigating(false);
        const markers = loadSubregionMarkers(request.subregion);
        void preloadMapFonts(request.regionKey).catch((reason: unknown) => console.warn('Layer map fonts unavailable:', reason));
        const prepared = worldRef.current?.readyTerrain(request.subregion);
        void Promise.all([loadRegion(request, abort.signal, prepared), markers]).then(async ([region, points]) => {
            if (abort.signal.aborted) return;
            const activeScene = sceneRef.current;
            const world = worldRef.current;
            let view: RegionView | undefined;
            if (world) {
                setNavigating(true);
                await world.enter(region.subregion, abort.signal);
                if (abort.signal.aborted) return;
            } else if (activeScene && activeScene.level !== region.level) {
                useViewState.getState().saveLayerView(activeScene.snapshotView());
                setNavigating(true);
                view = await activeScene.navigate(region, request, abort.signal);
                if (abort.signal.aborted) return;
            }
            const saved = activeScene || world || request.pointId ? undefined : useViewState.getState().getLayerView(region.subregion);
            const remembered = saved?.level === region.level ? saved.view : undefined;
            const restoredFloor = remembered && region.floors.some(({ number }) => number === remembered.floor)
                ? remembered.floor : null;
            useRegion.setState({
                currentRegionKey: request.regionKey, currentSubregionKey: request.subregion,
                subregionSwitchRequest: null,
            });
            useMarkerStore.setState((state) => ({
                points: points.filter(({ id }) => Boolean(region.points[id])).map(({ id }) => id),
                visibleSubregionKey: request.subregion,
                ...(state.currentActivePoint && region.points[state.currentActivePoint.id] ? {} : {
                    currentActivePoint: null, commentOpenRequest: null, imageOpenRequest: null,
                }),
            }));
            const pointId = request.pointId && Object.prototype.hasOwnProperty.call(region.points, request.pointId)
                ? request.pointId : undefined;
            writeMapHistory('layers', { regionKey: region.regionKey, subregionKey: region.subregion, pointId });
            setFloor(restoredFloor);
            setNavigating(false);
            setWorldRegionKey(undefined);
            setCurrent({ region, destination: request, pointId, view, remembered: remembered && { ...remembered, floor: restoredFloor } });
        }).catch((reason: Error) => {
            if (!abort.signal.aborted) {
                const fallback = index.current?.[request.subregion];
                if (!sceneRef.current && fallback && fallback !== request.level &&
                    reason.message.startsWith('Layer map data returned HTTP 404')) {
                    setRequest({ ...request, level: fallback, pointId: undefined });
                    return;
                }
                setNavigating(false);
                setError(reason.message);
            }
        });
        return () => abort.abort();
    }, [request, attempt]);

    useEffect(() => {
        if (!request || !showLandmarks) return;
        const abort = new AbortController();
        // The scene joins this download once the terrain and markers are ready.
        void loadRegionLandmark(request, abort.signal).catch(() => undefined);
        return () => abort.abort();
    }, [request, attempt, showLandmarks]);

    const selectRegion = useCallback((regionKey: string, subregion?: string) => {
        if (worldOpen && !subregion && hasLayerPreview(regionKey)) {
            setRequest(undefined);
            setError(undefined);
            setNavigating(false);
            setWorldRegionKey(regionKey);
            return;
        }
        const scope = { regionKey, subregionKey: subregion ?? null };
        const available = index.current;
        if (available || !hasLayerPreview(regionKey)) {
            pendingRegion.current = undefined;
            openRegion(scope, available ?? {});
        } else {
            pendingRegion.current = { scope, replace: false };
        }
    }, [openRegion, worldOpen]);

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
        if (mode !== 'region') {
            setWorldMode(mode);
            if (worldOpen) return;
            const snapshot = sceneRef.current?.snapshotView();
            if (snapshot) setCurrent((item) => item && { ...item, remembered: snapshot.view });
        }
        setRequest(undefined);
        setError(undefined);
        setNavigating(false);
        setWorldRegionKey(mode === 'region' ? undefined : current?.region.regionKey ?? entryScope.regionKey);
    }, [current?.region.regionKey, entryScope.regionKey, worldOpen]);

    const onResetView = useCallback(() => {
        if (worldRegionKey) {
            worldRef.current?.focus(worldRegionKey);
            return;
        }
        setFloor(null);
        sceneRef.current?.resetView();
    }, [worldRegionKey]);

    const region = current?.region;
    const busy = Boolean(request && request !== current?.destination && !error);
    const controlRegionKey = worldRegionKey ?? region?.regionKey ?? request?.regionKey ?? entryScope.regionKey;
    const controlSubregion = worldOpen ? null : region?.subregion ?? request?.subregion ?? entryScope.subregionKey;
    const preparing = busy ? request?.regionKey ?? null : null;
    const floors = worldOpen ? emptyFloors : region?.floors ?? emptyFloors;
    const controlFloor = worldOpen ? null : floor;
    const controls = useCallback((sidebarOpen: boolean) => <MemoizedMapControls sidebarOpen={sidebarOpen}
        currentRegionKey={controlRegionKey} subregion={controlSubregion} preparing={preparing}
        floors={floors} floor={controlFloor} onFloor={setFloor} onSelectRegion={selectRegion}
        onSelectView={onSelectView} onResetView={onResetView} />,
    [controlRegionKey, controlSubregion, preparing, floors, controlFloor, selectRegion, onSelectView, onResetView]);

    const showLegend = Boolean(region && (worldOpen || !error));
    const overviewItems = overviewRegions?.regionKey === worldRegionKey ? overviewRegions?.regions ?? emptyWorld : emptyWorld;
    const mode = worldOpen ? worldMode : 'region';
    const overviewBusy = worldOpen && busy;
    const legend = useMemo(() => {
        if (showLegend && region) return <LayerLegend region={region} floor={floor}
            playingMechanisms={playingMechanisms} onPlayMechanisms={setPlayingMechanisms}
            showLandmarks={showLandmarks} onShowLandmarks={setShowLandmarks} mode={mode} onMode={selectMode}
            onDialIntent={mode === 'mesh' && !overviewBusy ? preloadDial : undefined}
            hidden={hiddenFacilities} onToggleFacility={toggleFacility}
            overview={{ busy: overviewBusy, normalized, regions: overviewItems, hovered: hoveredArea, onNormalize: setNormalized }} />;
        return undefined;
    }, [mode, selectMode, overviewBusy, showLegend, region, floor, playingMechanisms, showLandmarks,
        normalized, overviewItems, hoveredArea, hiddenFacilities, toggleFacility]);

    const zoom = worldOpen ? worldScene?.zoom : scene?.zoom;
    useLayoutEffect(() => {
        onChromeChange({ overview: worldOpen, zoom, legend, controls });
    }, [onChromeChange, worldOpen, zoom, legend, controls]);
    useLayoutEffect(() => () => onChromeChange(undefined), [onChromeChange]);

    return <div className={styles.surface}>
        {worldRegionKey ? <WorldCanvas key={worldRegionKey} mode={worldMode} regionKey={worldRegionKey} startRegion={current?.region.subregion}
            busy={Boolean(request && !error)} error={error}
            onEnter={selectRegion} onScene={setActiveWorld} onRegions={setOverviewRegions} onHover={setHoveredArea} /> :
        <LayersCanvas key={current?.region.level} region={current?.region} arrival={current?.destination.arrival} pointId={current?.pointId}
            view={current?.view} remembered={current?.remembered} navigating={navigating} floor={floor} onFloor={setFloor} onTravel={setRequest}
            onSceneReady={setActiveScene} error={error} retry={() => setAttempt((n) => n + 1)} />}
    </div>;
}
