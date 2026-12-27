import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { preloadMapFonts } from '@/locale';
import { findMarkerById, getLoadedSubregionMarkers, loadSubregionMarkers } from '@/data/marker';
import { REGION_DICT } from '@/data/map';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import { LOCATOR_RETURN_CURRENT_EVENT, useLocatorStore, type LocatorConfirmation } from '@/store/locator';
import { useAuthStore } from '@/store/auth';
import { resolveLayerMode } from '@/store/layer';
import useViewState, { type LayerView, type WorldView } from '@/store/viewState';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { getEFTrackerBindingKey, readEFTrackerConf, subscribeEFTrackerConf } from '@/services/endfield';
import type { Raster } from '@/services/heatmap/client';
import { getHeatmapScene, type Scene } from '@/services/heatmap/scenes';
import { hasLayerPreview, writeMapHistory, type MapScope, type MapView, type PreviewMode } from '@/services/routing/mapView';
import { findLayerPointLevel, indexedLayerDestination, loadManifest, loadRegion, loadRegionIndex, loadRegionLandmark, peekRegion, peekRegionIndex,
    type Destination, type FacilityKind, type Floor, type Region, type RegionIndex } from '../../model/region';
import { navigateToPlanarPoint, registerSurfacePointNavigation, type SharedPointTarget } from '@/services/map/navigation';
import type { ZoomMap } from '@/services/map/types';
import { LayersCanvas } from '../regionCanvas/LayersCanvas';
import { MapControls } from '../controls/MapControls';
import { LayerLegend } from '../legend/LayerLegend';
import { WorldCanvas, type OverviewScene, type TerrainReturn } from '../worldCanvas/WorldCanvas';
import { getCachedWorldManifest, loadWorld, type WorldMode, type WorldRegion } from '../../model/world';
import type { GraphicsCache, MapScene, RegionView } from '../../scene/region/scene';
import type { TrackerPreferences, TrackerSample, TrackerView } from '../../scene/tracker/trackerCamera';
import { confirmsOutdoorArrival, resolveLocatorTarget, resolveOutdoorLocatorTarget, resolvePlanarLocatorTarget, sameDestination, sharedOutdoorScene,
    type LocatorTarget } from './locatorTarget';
import { elevationGap } from '../../scene/region/layerCameraFrame.ts';
import { resolveCameraFrame } from '../../scene/region/floorMesh.ts';
import styles from './layerSurface.module.scss';

const MemoizedMapControls = memo(MapControls);
const emptyFloors: Floor[] = [];
const emptyWorld: WorldRegion[] = [];
const preloadDial = () => { void import('../../dial/dialScene').catch(() => {}); };

type Request = Destination & {
    pointId?: string;
    navigation?: { target: SharedPointTarget; openPlanar: () => void };
    rememberMode?: boolean;
    locator?: { exact: boolean };
    fallbackLevel?: string;
};
type RegionEntry = { scope: MapScope; replace?: boolean; returnToRegion?: boolean; returnLevel?: string };

function regionRequest({ scope, replace = false, returnToRegion, returnLevel }: RegionEntry,
    available: RegionIndex, pointLevel?: string): Request | undefined {
    const views = useViewState.getState();
    const recent = pointLevel || returnLevel ? undefined :
        !scope.subregionKey ? views.getRegionLayerView(scope.regionKey) :
            replace || returnToRegion ? views.getLayerView(scope.subregionKey) : undefined;
    const target = indexedLayerDestination(scope, available, REGION_DICT[scope.regionKey].subregions, recent);
    if (!target) return;
    const level = pointLevel ?? returnLevel ?? target.level;
    const indexed = available[target.subregion];
    return { ...target, level, pointId: pointLevel ? scope.pointId : undefined,
        rememberMode: !replace, fallbackLevel: !pointLevel && level !== indexed ? indexed : undefined };
}

function writeLayerLocation(scope: MapScope, mode: PreviewMode, replace = true) {
    useRegion.setState({
        currentRegionKey: scope.regionKey,
        currentSubregionKey: mode === 'region' ? scope.subregionKey : null,
        subregionSwitchRequest: null,
    });
    writeMapHistory('layers', { ...scope, layerMode: mode }, replace);
}

export interface LayerChrome {
    zoom?: ZoomMap;
    legend?: ReactNode;
    overview?: boolean;
    heatmapScene?: Scene;
    controls: (sidebarOpen: boolean) => ReactNode;
}

interface Props {
    entryScope: MapScope;
    graphicsCache?: GraphicsCache;
    compact: boolean;
    onSelectView: (view: MapView, scope: MapScope, replace?: boolean) => void;
    onChromeChange: (chrome: LayerChrome | undefined) => void;
    resolveRegionView?: (regionKey: string) => MapView;
    onSyncRegionScope?: (scope: MapScope) => void;
    onRememberMode?: (regionKey: string, mode: PreviewMode) => void;
    heatmapRaster?: Raster;
}

export default function LayerSurface({ entryScope, compact, graphicsCache, onSelectView, onChromeChange, resolveRegionView, onRememberMode, onSyncRegionScope, heatmapRaster }: Props) {
    const initialMode = entryScope.pointId ? 'region' : entryScope.layerMode ?? 'region';
    const [availableIndex, setAvailableIndex] = useState(peekRegionIndex);
    const index = useRef(availableIndex);
    // A point link or an active locator must still resolve its actual level first.
    const [request, setRequest] = useState<Request | undefined>(() =>
        initialMode === 'region' && availableIndex && !entryScope.pointId && !useLocatorStore.getState().lastPosition
            ? regionRequest({ scope: entryScope, replace: true }, availableIndex) : undefined);
    const pendingRegion = useRef<RegionEntry | undefined>(
        initialMode === 'region' && !request ? { scope: entryScope, replace: true } : undefined);
    const [current, setCurrent] = useState<{ region: Region; destination: Destination; pointId?: string; navigation?: SharedPointTarget;
        view?: RegionView; remembered?: LayerView; reveal?: boolean; locator?: boolean }>();
    const transition = useRef<AbortController>(undefined);
    const [pendingMode, setPendingMode] = useState<PreviewMode>();
    const [returning, setReturning] = useState<TerrainReturn>();
    const overviews = useRef(new Map<string, WorldView>());
    const startTransition = useCallback(() => {
        transition.current?.abort();
        const controller = new AbortController();
        transition.current = controller;
        setPendingMode(undefined);
        return controller;
    }, []);
    useLayoutEffect(() => () => transition.current?.abort(), []);
    const scopeRegion = useRef(entryScope.regionKey);
    useLayoutEffect(() => { scopeRegion.current = entryScope.regionKey; }, [entryScope.regionKey]);
    const updateScope = useCallback((scope: MapScope, mode: PreviewMode, push = false) => {
        if (scope.regionKey !== scopeRegion.current) onSyncRegionScope?.({ ...scope, layerMode: mode });
        writeLayerLocation(scope, mode, !push);
    }, [onSyncRegionScope]);
    const [overviewLegendRegion, setOverviewLegendRegion] = useState<Omit<Region, 'batches'>>();
    const [{ id: floor, explicit: floorExplicit }, setFloor] = useState<{ id: number | null; explicit: boolean }>({
        id: null, explicit: true,
    });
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
    const previousPosition = useLocatorStore((state) => state.previousPosition);
    const positionBinding = useLocatorStore((state) => state.positionBinding);
    const viewMode = useLocatorStore((state) => state.viewMode);
    const [trackerConfig, setTrackerConfig] = useState(readEFTrackerConf);
    const owner = useAuthStore((state) => state.sessionOwnerVersion);
    const binding = getEFTrackerBindingKey(trackerConfig, owner);
    const priorBinding = useRef(binding);
    const stalePacket = useRef<typeof lastPosition>(null);
    const changedBinding = priorBinding.current !== binding;
    const packet = positionBinding !== null ? (positionBinding === binding ? lastPosition : null) :
        changedBinding || lastPosition === stalePacket.current ? null : lastPosition;
    const [gestureHeld, setGestureHeld] = useState(false);
    const returnCounter = useRef(0);
    const [activeReturnId, setActiveReturnId] = useState(0);
    const [pendingReturn, setPendingReturn] = useState(false);
    const returnIntent = useRef(false);
    const planarRequested = useRef(false);
    const locatorDestination = useRef<Destination>(undefined);
    const locatorSource = useRef<{ packet: NonNullable<typeof lastPosition>; binding: string; exact: boolean }>(undefined);
    const preferences = useRef<{ binding: string; view: TrackerPreferences }>(undefined);
    const adoptedRequests = useRef(new WeakMap<Request, { exact: boolean }>());
    const surface = useRef<HTMLDivElement>(null);
    const activePointers = useRef(new Set<number>());
    const wheelQuiet = useRef<ReturnType<typeof setTimeout>>(undefined);
    const interactionListeners = useRef(new Set<() => void>());
    const interacting = useCallback(() => Boolean(activePointers.current.size || wheelQuiet.current !== undefined ||
        sceneRef.current?.isGestureHeld), []);
    const notifyInteraction = useCallback(() => {
        setGestureHeld(interacting());
        for (const listener of interactionListeners.current) listener();
    }, [interacting]);
    const region = current?.region;
    const { mapId, levelId, subregionKey } = packet ?? {};
    const spatial = mapId !== undefined && levelId !== undefined && sharedOutdoorScene(mapId, levelId);
    // Only a shared outdoor scene needs coordinates for destination resolution.
    const lat = spatial ? lastPosition?.lat : 0;
    const lng = spatial ? lastPosition?.lng : 0;
    const location = useMemo(() => mapId !== undefined && levelId !== undefined && lat !== undefined && lng !== undefined
        ? { mapId, levelId, subregionKey, lat, lng, binding } : undefined, [mapId, levelId, subregionKey, lat, lng, binding]);
    const [resolved, setResolved] = useState<{ location: NonNullable<typeof location>; target: LocatorTarget }>();
    const immediate = useMemo(() => location && (resolvePlanarLocatorTarget(location) ??
        (availableIndex && resolveOutdoorLocatorTarget(location, availableIndex))), [location, availableIndex]);
    const target = immediate ?? (resolved?.location === location ? resolved?.target : undefined);
    const inferred = target?.kind === 'layers' && !target.exact ? target.destination : undefined;
    const confirmed = !inferred || Boolean(packet && availableIndex &&
        confirmsOutdoorArrival(previousPosition, inferred, packet.sequence, availableIndex));
    const retainedSample = useRef<{ binding: string; mapId?: string; levelId?: string; region: Region; sample: TrackerSample }>(undefined);
    useLayoutEffect(() => {
        notifyInteraction();
        return scene?.onGestureChange(notifyInteraction);
    }, [scene, notifyInteraction]);
    useLayoutEffect(() => {
        const element = surface.current;
        if (!element) return;
        const owner = element.ownerDocument.defaultView ?? window;
        const pointers = activePointers.current;
        const press = (event: PointerEvent) => {
            pointers.add(event.pointerId);
            notifyInteraction();
        };
        const release = (event: PointerEvent) => {
            if (pointers.delete(event.pointerId)) queueMicrotask(notifyInteraction);
        };
        const reset = () => {
            pointers.clear();
            clearTimeout(wheelQuiet.current);
            wheelQuiet.current = undefined;
            queueMicrotask(notifyInteraction);
        };
        const wheel = (event: WheelEvent) => {
            if (!event.deltaX && !event.deltaY && !event.deltaZ) return;
            clearTimeout(wheelQuiet.current);
            wheelQuiet.current = setTimeout(() => {
                wheelQuiet.current = undefined;
                notifyInteraction();
            }, 120);
            notifyInteraction();
        };
        element.addEventListener('pointerdown', press, true);
        element.addEventListener('lostpointercapture', release, true);
        element.addEventListener('wheel', wheel, { capture: true, passive: true });
        owner.addEventListener('pointerup', release, true);
        owner.addEventListener('pointercancel', release, true);
        owner.addEventListener('blur', reset);
        return () => {
            element.removeEventListener('pointerdown', press, true);
            element.removeEventListener('lostpointercapture', release, true);
            element.removeEventListener('wheel', wheel, true);
            owner.removeEventListener('pointerup', release, true);
            owner.removeEventListener('pointercancel', release, true);
            owner.removeEventListener('blur', reset);
            pointers.clear();
            clearTimeout(wheelQuiet.current);
            wheelQuiet.current = undefined;
        };
    }, [notifyInteraction]);
    const follow = Boolean(trackerConfig?.enabled && (viewMode === 'tracking' || pendingReturn));
    const finishReturn = useCallback(() => {
        returnIntent.current = false;
        setPendingReturn(false);
    }, []);
    const cancelReturn = useCallback(() => {
        finishReturn();
        setActiveReturnId(0);
    }, [finishReturn]);
    useLayoutEffect(() => {
        if (priorBinding.current === binding) return;
        priorBinding.current = binding;
        stalePacket.current = lastPosition;
        preferences.current = undefined;
        cancelReturn();
    }, [binding, lastPosition, cancelReturn]);
    const detach = useCallback(() => {
        cancelReturn();
        const store = useLocatorStore.getState();
        if (store.viewMode !== 'off') store.setViewMode('detached');
    }, [cancelReturn]);
    const locatorNavigationActive = useCallback(() => {
        const config = readEFTrackerConf();
        return Boolean(config?.enabled && (returnIntent.current ||
            ((config.locatorSync || config.centerOnPosition) && useLocatorStore.getState().viewMode === 'tracking')));
    }, []);
    const needsConfirmation = Boolean(inferred && !confirmed && !sameDestination(region, inferred) && locatorNavigationActive());
    useEffect(() => {
        if (!packet || !needsConfirmation) return;
        const intent: LocatorConfirmation = {
            binding,
            sequence: packet.sequence,
            isLive: () => locatorNavigationActive() &&
                getEFTrackerBindingKey(readEFTrackerConf(), useAuthStore.getState().sessionOwnerVersion) === binding,
        };
        useLocatorStore.setState({ confirmation: intent });
        return () => {
            if (useLocatorStore.getState().confirmation === intent) useLocatorStore.setState({ confirmation: null });
        };
    }, [packet, needsConfirmation, inferred?.level, inferred?.regionKey, inferred?.subregion, binding, locatorNavigationActive]);
    const selectFloor = useCallback((next: number | null) => {
        detach();
        setElevation(null);
        setFloor({ id: next, explicit: true });
    }, [detach]);
    const selectElevation = useCallback((next: number | null) => {
        detach();
        if (next !== null) setFloor({ id: null, explicit: true });
        setElevation(next);
    }, [detach]);
    const handleCanvasFloor = useCallback((next: number | null) => {
        setElevation(null);
        setFloor({ id: next, explicit: true });
    }, []);
    const travel = useCallback((next: Destination) => {
        detach();
        pendingRegion.current = undefined;
        transition.current?.abort();
        setRequest({ ...next, rememberMode: true });
    }, [detach]);

    const setActiveScene = useCallback((next: MapScene | undefined) => {
        if (!next) {
            const view = sceneRef.current?.trackerPreferences;
            const sceneBinding = sceneRef.current?.trackerBinding;
            if (view && sceneBinding) preferences.current = { binding: sceneBinding, view };
        }
        sceneRef.current = next;
        setScene(next);
    }, []);
    const finishTerrainReturn = useCallback((signal: AbortSignal) => {
        if (!signal.aborted && transition.current?.signal === signal) setPendingMode(undefined);
    }, []);
    const setActiveWorld = useCallback((next?: OverviewScene) => {
        worldRef.current = next;
        setWorldScene(next);
    }, []);

    useEffect(() => {
        const updateConfig = () => {
            const config = readEFTrackerConf();
            setTrackerConfig(config);
            if (!config?.enabled) cancelReturn();
        };
        const returnCurrent = () => {
            returnIntent.current = true;
            setPendingReturn(true);
            setActiveReturnId(++returnCounter.current);
            setElevation(null);
            setFloor({ id: null, explicit: false });
        };
        const unsubscribe = subscribeEFTrackerConf(updateConfig);
        window.addEventListener(LOCATOR_RETURN_CURRENT_EVENT, returnCurrent);
        return () => {
            unsubscribe();
            window.removeEventListener(LOCATOR_RETURN_CURRENT_EVENT, returnCurrent);
        };
    }, [cancelReturn]);

    useLayoutEffect(() => {
        if (viewMode === 'tracking' && !interacting()) {
            setElevation(null);
            setFloor((current) => current.id === null && !current.explicit ? current : { id: null, explicit: false });
        }
    }, [viewMode, gestureHeld, interacting]);

    useLayoutEffect(() => {
        if (viewMode === 'off') {
            preferences.current = undefined;
            cancelReturn();
        }
    }, [viewMode, cancelReturn]);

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
    }, [location, locatorVisible, region, attempt, spatial, immediate, activeReturnId]);

    useLayoutEffect(() => {
        if (packet && packet !== useLocatorStore.getState().lastPosition) return;
        if (!packet || target?.kind !== 'layers' || !confirmed) locatorDestination.current = undefined;
        if (!packet || !target) return;
        if (!locatorNavigationActive()) return;
        if (target.kind === 'planar') {
            if (interacting()) return;
            if (planarRequested.current) return;
            planarRequested.current = true;
            pendingRegion.current = undefined;
            setRequest(undefined);
            useLocatorStore.getState().setPendingPlanarFocus({
                lat: packet.lat, lng: packet.lng,
                regionKey: target.scope.regionKey, subregionKey: target.scope.subregionKey,
            });
            cancelReturn();
            onSelectView('map', target.scope, true);
            return;
        }
        if (target.kind !== 'layers') return;

        const { destination, exact } = target;
        const isLoaded = sameDestination(region, destination);
        if (!isLoaded && !confirmed) {
            locatorDestination.current = undefined;
            return;
        }
        locatorDestination.current = destination;
        locatorSource.current = { packet, binding, exact };
        if (!isLoaded && request && sameDestination(request, destination) && !request.locator) {
            adoptedRequests.current.set(request, { exact });
        }
        if (interacting()) return;
        pendingRegion.current = undefined;
        if (worldOpen && isLoaded) {
            setWorldRegionKey(undefined);
            setElevation(null);
            setFloor({ id: null, explicit: false });
            setCurrent((value) => value && { ...value, remembered: undefined, pointId: undefined, navigation: undefined });
            transition.current?.abort();
            updateScope({ regionKey: destination.regionKey, subregionKey: destination.subregion }, 'region');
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
            setFloor({ id: null, explicit: false });
            setRequest({ ...destination, locator: { exact } });
        } else if (request && !request.locator) {
            setElevation(null);
            setFloor({ id: null, explicit: false });
        }
    }, [packet, target, binding, confirmed, gestureHeld, interacting, pendingReturn, viewMode, trackerConfig,
        locatorNavigationActive, cancelReturn, finishReturn, onSelectView, region, request, worldOpen, updateScope]);

    useLayoutEffect(() => {
        if (!request || request === current?.destination || (!request.locator && !adoptedRequests.current.has(request))) return;
        const canNavigate = locatorNavigationActive();
        if (canNavigate && sameDestination(locatorDestination.current, request)) return;
        // Preserve a replacement queued by the locator effect in the same commit.
        setRequest((pending) => pending === request ? undefined : pending);
        setNavigating(false);
        setError(undefined);
        if (!current && !worldOpen && !planarRequested.current && (!canNavigate || !locatorDestination.current)) {
            pendingRegion.current = { scope: entryScope, replace: true };
            setAttempt((n) => n + 1);
        }
    }, [viewMode, trackerConfig, pendingReturn, request, current, packet, target, confirmed, locatorNavigationActive, entryScope, worldOpen]);

    const destination = target?.kind === 'layers' ? target.destination : undefined;
    const showingLocator = Boolean(packet && trackerConfig?.enabled && locatorVisible && region);
    const acceptedSample = useMemo<TrackerSample | null>(() => showingLocator && packet && region
        && sameDestination(region, destination) ? {
            level: region.level,
            // The Dijiang live feed uses horizontal axes rotated relative to the deck geometry.
            position: region.level === 'base01_lv001'
                ? [-packet.gameZ, packet.gameY, packet.gameX]
                : [packet.gameX, packet.gameY, packet.gameZ],
            sequence: packet.sequence,
            receivedAtMs: packet.receivedAtMs,
        } : null, [showingLocator, packet, region, destination]);
    const retained = retainedSample.current;
    const compatiblePending = showingLocator && !target && retained?.binding === binding &&
        retained.mapId === mapId && retained.levelId === levelId && retained.region === region;
    const trackerSample = acceptedSample ?? (compatiblePending ? retained.sample : null);
    useLayoutEffect(() => {
        retainedSample.current = trackerSample && region ? { binding, mapId, levelId, region, sample: trackerSample } : undefined;
    }, [binding, levelId, mapId, region, trackerSample]);
    const centerOnPosition = trackerConfig?.centerOnPosition ?? false;
    const returnId = trackerConfig?.enabled && !changedBinding ? activeReturnId : 0;
    const trackerView = useMemo<TrackerView>(() => ({
        follow, centerOnPosition, returnId, mode: viewMode, bindingKey: binding,
        preferences: (scene?.trackerBinding === binding ? scene.trackerPreferences :
            preferences.current?.binding === binding ? preferences.current.view : undefined),
    }), [follow, centerOnPosition, returnId, viewMode, binding, scene]);

    const openRegion = useCallback((entry: RegionEntry, available: RegionIndex, pointLevel?: string) => {
        transition.current?.abort();
        const next = regionRequest(entry, available, pointLevel);
        if (next) setRequest(next);
        else onSelectView('map', entry.scope, entry.replace ?? false);
    }, [onSelectView]);

    useLayoutEffect(() => registerSurfacePointNavigation((target) => {
        const { signal } = startTransition();
        pendingRegion.current = undefined;
        detach();
        setRequest(undefined);
        setNavigating(false);
        setError(undefined);
        if (!worldOpen && region?.regionKey === target.regionKey &&
            (!target.subregionKey || region.subregion === target.subregionKey) && region.points[target.pointId]) {
            setCurrent((value) => value && { ...value, navigation: target });
            return;
        }
        const openPlanar = () => {
            onSelectView('map', {
                regionKey: target.regionKey, subregionKey: target.subregionKey ?? null, pointId: target.pointId,
            });
            navigateToPlanarPoint(target);
        };
        const resolvePoint = async () => {
            const subregion = target.subregionKey ?? (await findMarkerById(target.pointId))?.subregId;
            const level = subregion && await findLayerPointLevel({ ...target, subregionKey: subregion }, signal);
            if (signal.aborted) return;
            if (level && subregion) {
                setRequest({
                    regionKey: target.regionKey, subregion, level, pointId: target.pointId,
                    navigation: { target, openPlanar }, rememberMode: true,
                });
            } else openPlanar();
        };
        void resolvePoint().catch(() => { if (!signal.aborted) openPlanar(); });
    }), [detach, onSelectView, region, startTransition, worldOpen]);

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
                openRegion(pending, loaded, pointLevel);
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
        void loadManifest(target, abort.signal).then((loaded) => {
            if (!abort.signal.aborted) setOverviewLegendRegion(loaded);
        }).catch((reason: unknown) => {
            if (!abort.signal.aborted) console.warn('Layer legend region unavailable:', reason);
        });
        return () => abort.abort();
    }, [worldRegionKey, region, availableIndex, entryScope, attempt]);

    useLayoutEffect(() => {
        if (!request) return;
        const abort = startTransition();
        setError(undefined);
        setNavigating(false);
        const locatorArrival = () => request.locator ?? adoptedRequests.current.get(request);
        if (sceneRef.current?.level === request.level && !worldRef.current && !request.pointId && !locatorArrival()) {
            setRequest((pending) => pending === request ? undefined : pending);
            return () => abort.abort();
        }
        void preloadMapFonts(request.regionKey).catch((reason: unknown) => console.warn('Layer map fonts unavailable:', reason));
        const prepared = worldRef.current?.readyTerrain(request.subregion);
        const canCommitLocator = () => {
            const { lastPosition: live, previousPosition, positionBinding } = useLocatorStore.getState();
            const source = locatorSource.current;
            if (!live || !source || live.mapId !== source.packet.mapId || live.levelId !== source.packet.levelId ||
                (positionBinding !== null ? positionBinding !== source.binding : live === stalePacket.current) ||
                getEFTrackerBindingKey(readEFTrackerConf(), useAuthStore.getState().sessionOwnerVersion) !== source.binding ||
                !locatorNavigationActive() || !sameDestination(locatorDestination.current, request)) return false;
            if (source.exact) return live.subregionKey === source.packet.subregionKey;
            const available = index.current;
            if (!available) return false;
            const latest = resolveOutdoorLocatorTarget(live, available);
            return latest?.kind === 'layers' && !latest.exact && sameDestination(latest.destination, request) &&
                confirmsOutdoorArrival(previousPosition, latest.destination, live.sequence, available);
        };
        const discardInvalidLocator = (locator: ReturnType<typeof locatorArrival>) => {
            if (abort.signal.aborted) return true;
            if (!locator || canCommitLocator()) return false;
            setRequest((pending) => pending === request ? undefined : pending);
            setNavigating(false);
            return true;
        };
        const awaitInteraction = () => new Promise<void>((resolve) => {
            const finish = () => {
                if (!abort.signal.aborted && interacting() && canCommitLocator()) return;
                interactionListeners.current.delete(finish);
                abort.signal.removeEventListener('abort', finish);
                resolve();
            };
            interactionListeners.current.add(finish);
            abort.signal.addEventListener('abort', finish, { once: true });
            finish();
        });
        const enter = async (region: Region, points: ReturnType<typeof getLoadedSubregionMarkers>) => {
            if (abort.signal.aborted) return;
            let locator = locatorArrival();
            while (locator && !abort.signal.aborted && interacting() && canCommitLocator()) await awaitInteraction();
            if (discardInvalidLocator(locator)) return;
            if (!locator && request.navigation &&
                (!region.points[request.navigation.target.pointId] || !points.some(({ id }) => id === request.pointId))) {
                request.navigation.openPlanar();
                return;
            }
            const activeScene = sceneRef.current;
            const world = worldRef.current;
            let view: RegionView | undefined;
            let reveal = false;
            const crossScope = region.regionKey !== scopeRegion.current;
            const saved = locator || request.pointId ? undefined : useViewState.getState().getLayerLevelView(region.level);
            let remembered = saved?.regionKey === region.regionKey && saved.subregionKey === region.subregion &&
                !saved.view.automatic ? resolveCameraFrame(region, saved.view) : undefined;
            const frameVersion = elevationGap(region.level)?.cameraFrameVersion;
            const targetCamera = remembered?.cameraFrameVersion === frameVersion ? remembered : undefined;
            // World renders the indexed level only, even when another level shares this subregion.
            if (world && !locator && !crossScope && index.current?.[region.subregion] === region.level) {
                setNavigating(true);
                if (world.mode === 'mesh') {
                    world.addTerrain(region.subregion, region, region.level);
                    const overview = world.snapshotView();
                    if (overview) overviews.current.set(region.regionKey, overview);
                    const entered = await world.enter(region.subregion, abort.signal, {
                        targetCamera, region, arrival: request.arrival,
                    });
                    if (abort.signal.aborted) return;
                    if (entered.status === 'aborted') {
                        setNavigating(false);
                        setRequest((pending) => pending === request ? undefined : pending);
                        return;
                    }
                    view = entered.view;
                    reveal = true;
                } else {
                    await world.enter(region.subregion, abort.signal);
                    if (abort.signal.aborted) return;
                }
            } else if (activeScene && activeScene.level !== region.level) {
                if (!locator && !locatorNavigationActive()) {
                    const snapshot = activeScene.snapshotRememberedView();
                    if (snapshot) useViewState.getState().saveLayerView(snapshot);
                }
                setNavigating(true);
                view = await activeScene.navigate(region, request, abort.signal, targetCamera);
                if (abort.signal.aborted) return;
            }
            locator = locatorArrival();
            while (locator && !abort.signal.aborted && interacting() && canCommitLocator()) await awaitInteraction();
            if (discardInvalidLocator(locator)) return;
            if (remembered && (locator || !useUiPrefsStore.getState().prefsViewStateEnabled)) {
                remembered = undefined;
                view = undefined;
            }
            const tracking = useLocatorStore.getState().viewMode === 'tracking';
            const restoredFloor = !tracking && remembered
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
            updateScope({ regionKey: region.regionKey, subregionKey: region.subregion, pointId }, 'region',
                crossScope && !locator && Boolean(request.rememberMode));
            setElevation(null);
            setFloor({ id: restoredFloor, explicit: !locator && !tracking });
            // Publishing a loaded region replaces the scene, including after a retry.
            if (!locator || !returnIntent.current) setActiveReturnId(0);
            setNavigating(false);
            setWorldRegionKey(undefined);
            setReturning(undefined);
            setCurrent({ region, destination: request, pointId: request.navigation ? undefined : pointId,
                navigation: locator ? undefined : request.navigation?.target, view, reveal, locator: Boolean(locator),
                remembered: remembered && { ...remembered, floor: restoredFloor } });
        };
        // Joining a resolved promise would paint an empty surface for another frame.
        // Only take the synchronous path for a plain, completely loaded initial entry.
        const cached = !sceneRef.current && !worldRef.current && !request.pointId && !locatorArrival() &&
            !useLocatorStore.getState().lastPosition ? peekRegion(request) : undefined;
        const points = cached && getLoadedSubregionMarkers(request.subregion);
        const loading = cached && points?.length ? enter(cached, points) :
            Promise.all([loadRegion(request, abort.signal, prepared), loadSubregionMarkers(request.subregion)])
                .then(([region, markers]) => enter(region, markers));
        void loading.catch((reason: Error) => {
            if (!abort.signal.aborted) {
                const locator = locatorArrival();
                if (discardInvalidLocator(locator)) return;
                if (request.navigation && !locator) {
                    request.navigation.openPlanar();
                    return;
                }
                const fallback = request.fallbackLevel ?? (!sceneRef.current ? index.current?.[request.subregion] : undefined);
                if (!locator?.exact && fallback && fallback !== request.level &&
                    reason.message.startsWith('Layer map data returned HTTP 404')) {
                    setRequest({ ...request, level: fallback, pointId: undefined });
                    return;
                }
                setNavigating(false);
                setError(reason.message);
            }
        });
        return () => abort.abort();
    }, [request, attempt, interacting, locatorNavigationActive, onRememberMode, startTransition, updateScope]);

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
        if (view !== 'layers') {
            onSelectView(view, scope);
            return;
        }
        transition.current?.abort();
        const mode = subregion ? 'region' : resolveLayerMode(regionKey);
        if (mode !== 'region') {
            pendingRegion.current = undefined;
            onRememberMode?.(regionKey, mode);
            updateScope(scope, mode, true);
            useMarkerStore.setState({
                visibleSubregionKey: null, currentActivePoint: null, commentOpenRequest: null, imageOpenRequest: null,
            });
            setCurrent(undefined);
            setRequest(undefined);
            setReturning(undefined);
            setPendingMode(undefined);
            setOverviewLegendRegion(undefined);
            setNavigating(false);
            setError(undefined);
            setWorldMode(mode);
            setWorldRegionKey(regionKey);
        } else if (index.current) {
            pendingRegion.current = undefined;
            openRegion({ scope }, index.current);
        } else {
            // The page can switch scope even before the level index is available.
            onSelectView('layers', { ...scope, layerMode: mode });
        }
    }, [detach, onSelectView, onRememberMode, openRegion, resolveRegionView, updateScope]);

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
        if (mode === 'region') {
            if (!worldOpen && current) {
                transition.current?.abort();
                pendingRegion.current = undefined;
                setPendingMode(undefined);
                setRequest(undefined);
                setNavigating(false);
                return;
            }
            const entry = { scope, returnToRegion: true,
                returnLevel: current?.region.regionKey === regionKey ? current.region.level : undefined };
            if (index.current) openRegion(entry, index.current);
            else pendingRegion.current = entry;
            return;
        }
        const controller = startTransition();
        const { signal } = controller;
        pendingRegion.current = undefined;
        setRequest(undefined);
        setError(undefined);
        setNavigating(false);
        const showOverview = () => {
            if (signal.aborted) return;
            const activeScene = sceneRef.current;
            const snapshot = activeScene?.snapshotRememberedView();
            const camera = activeScene?.snapshotLiveCamera();
            if (snapshot) useViewState.getState().saveLayerView(snapshot);
            setElevation(null);
            onRememberMode?.(regionKey, mode);
            updateScope(scope, mode);
            useMarkerStore.setState({ visibleSubregionKey: null });
            setWorldMode(mode);
            const seed = mode === 'mesh' && !worldOpen && region && camera ? {
                subregion: region.subregion, level: region.level, terrain: region, camera, signal,
                overview: overviews.current.get(regionKey) ?? useViewState.getState().getWorldView(regionKey),
            } : undefined;
            setReturning(seed);
            setPendingMode(seed ? 'mesh' : undefined);
            setWorldRegionKey(regionKey);
        };
        // A direct Region entry may not have requested the overview manifest yet.
        if (mode === 'mesh' && !worldOpen && !getCachedWorldManifest()) {
            setPendingMode(mode);
            void loadWorld(signal).then(showOverview).catch((reason: Error) => {
                if (!signal.aborted) {
                    setPendingMode(undefined);
                    setError(reason.message);
                }
            });
        } else showOverview();
    }, [detach, current, region, entryScope, onRememberMode, openRegion, startTransition, updateScope, worldOpen, worldRegionKey]);

    const onResetView = useCallback(() => {
        detach();
        if (worldRegionKey) {
            worldRef.current?.focus(worldRegionKey);
            return;
        }
        setElevation(null);
        setFloor({ id: null, explicit: true });
        sceneRef.current?.resetView();
    }, [detach, worldRegionKey]);

    const busy = Boolean(request && request !== current?.destination && !error);
    const destinationControls = busy ? request : undefined;
    const controlRegionKey = destinationControls?.regionKey ?? worldRegionKey ?? region?.regionKey ?? entryScope.regionKey;
    const controlSubregion = destinationControls?.subregion ?? (worldOpen ? null : region?.subregion ?? entryScope.subregionKey);
    const showFloors = !worldOpen && (!destinationControls || destinationControls.level === region?.level);
    const floors = showFloors ? region?.floors ?? emptyFloors : emptyFloors;
    const controlFloor = showFloors ? floor : null;
    const controls = useCallback((sidebarOpen: boolean) => <MemoizedMapControls sidebarOpen={sidebarOpen}
        currentRegionKey={controlRegionKey} subregion={controlSubregion}
        floors={floors} floor={controlFloor} onFloor={selectFloor} onSelectRegion={selectRegion}
        onSelectView={onSelectView} onResetView={onResetView} />,
    [controlRegionKey, controlSubregion, floors, controlFloor, selectFloor, selectRegion, onSelectView, onResetView]);

    const legendRegion = region ?? (worldOpen ? overviewLegendRegion : undefined);
    const showLegend = Boolean(legendRegion && (worldOpen || !error));
    const overviewItems = overviewRegions?.regionKey === worldRegionKey ? overviewRegions?.regions ?? emptyWorld : emptyWorld;
    const mode = worldOpen ? worldMode : 'region';
    const overviewBusy = worldOpen && busy;
    const transitioningTo = pendingMode ?? (busy ? 'region' : undefined);
    const legend = useMemo(() => {
        if (!showLegend || !legendRegion) return;
        const source = mode === 'region' && region
            ? { region, elevationCursor: { value: elevation, onChange: selectElevation, onSelectFloor: selectFloor } }
            : { region: legendRegion };
        return <LayerLegend {...source} floor={floor} compact={compact}
            playingMechanisms={playingMechanisms} onPlayMechanisms={setPlayingMechanisms}
            showLandmarks={showLandmarks} onShowLandmarks={setShowLandmarks} mode={mode} onMode={selectMode} pendingMode={transitioningTo}
            onDialIntent={mode === 'mesh' && !overviewBusy ? preloadDial : undefined}
            hidden={hiddenFacilities} onToggleFacility={toggleFacility}
            overview={{ busy: overviewBusy, normalized, regions: overviewItems, hovered: hoveredArea, onNormalize: setNormalized }} />;
    }, [compact, mode, selectMode, transitioningTo, overviewBusy, showLegend, legendRegion, region, floor, elevation, selectElevation, selectFloor,
        playingMechanisms, showLandmarks, normalized, overviewItems, hoveredArea, hiddenFacilities, toggleFacility]);

    const zoom = worldOpen ? worldScene?.zoom : scene?.zoom;
    const heatmapScene = !worldOpen && !busy && !error && region && scene?.level === region.level && elevation === null
        ? getHeatmapScene(region.level, floor ?? 0) : undefined;
    useLayoutEffect(() => {
        if (!scene || !heatmapScene || heatmapRaster?.scene !== heatmapScene) return;
        scene.setHeatmap(heatmapRaster);
        return () => scene.setHeatmap(undefined);
    }, [scene, heatmapScene, heatmapRaster]);
    useLayoutEffect(() => {
        onChromeChange({ overview: worldOpen, zoom, legend, controls, heatmapScene });
    }, [onChromeChange, worldOpen, zoom, legend, controls, heatmapScene]);
    useLayoutEffect(() => () => onChromeChange(undefined), [onChromeChange]);

    return <div className={styles.surface} ref={surface}>
        {worldRegionKey ? <WorldCanvas key={worldRegionKey} compact={compact} mode={worldMode} regionKey={worldRegionKey}
            startRegion={current?.region.subregion ?? entryScope.subregionKey ?? undefined}
            returning={returning} onReturnSettled={finishTerrainReturn} busy={Boolean(request && !error)} error={error}
            onEnter={selectRegion} onScene={setActiveWorld} onRegions={setOverviewRegions} onHover={setHoveredArea} /> :
        <LayersCanvas compact={compact} graphicsCache={graphicsCache} region={current?.region} arrival={current?.destination.arrival}
            pointId={current?.pointId} navigation={current?.navigation} locator={current?.locator}
            view={current?.view} remembered={current?.remembered} reveal={current?.reveal} navigating={navigating} floor={floor} floorExplicit={floorExplicit} onFloor={handleCanvasFloor}
            elevation={elevation} onElevation={selectElevation} onTravel={travel}
            trackerSample={trackerSample} trackerView={trackerView} onTrackerDetach={detach}
            onSceneReady={setActiveScene} error={error} retry={() => setAttempt((n) => n + 1)} />}
    </div>;
}
