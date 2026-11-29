import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { preloadMapFonts } from '@/locale';
import { loadSubregionMarkers } from '@/data/marker';
import { REGION_DICT } from '@/data/map';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import { LOCATOR_RETURN_CURRENT_EVENT, useLocatorStore, type LocatorConfirmation } from '@/store/locator';
import { useAuthStore } from '@/store/auth';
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
import type { TrackerPreferences, TrackerSample, TrackerView } from './trackerCamera';
import { confirmsOutdoorArrival, resolveLocatorTarget, resolveOutdoorLocatorTarget, resolvePlanarLocatorTarget, sameDestination, sharedOutdoorScene,
    type LocatorTarget } from './locatorTarget';
import styles from './layers.module.scss';

const MemoizedMapControls = memo(MapControls);
const emptyFloors: Floor[] = [];
const emptyWorld: WorldRegion[] = [];
const preloadDial = () => { void import('./dialScene').catch(() => {}); };
const bindingKey = (config: ReturnType<typeof readEFTrackerConf>, owner: number) =>
    JSON.stringify([owner, config?.baseUrl, config?.roleId, config?.serverId]);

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
    const binding = bindingKey(trackerConfig, owner);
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
        const press = (event: PointerEvent) => {
            activePointers.current.add(event.pointerId);
            notifyInteraction();
        };
        const release = (event: PointerEvent) => {
            if (activePointers.current.delete(event.pointerId)) queueMicrotask(notifyInteraction);
        };
        const reset = () => {
            activePointers.current.clear();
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
            activePointers.current.clear();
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
                bindingKey(readEFTrackerConf(), useAuthStore.getState().sessionOwnerVersion) === binding,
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
        window.addEventListener(LOCATOR_CONFIG_UPDATED_EVENT, updateConfig);
        window.addEventListener(LOCATOR_RETURN_CURRENT_EVENT, returnCurrent);
        return () => {
            window.removeEventListener(LOCATOR_CONFIG_UPDATED_EVENT, updateConfig);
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
            setFloor({ id: null, explicit: false });
            setRequest({ ...destination, locator: { exact } });
        } else if (request && !request.locator) {
            setElevation(null);
            setFloor({ id: null, explicit: false });
        }
    }, [packet, target, binding, confirmed, gestureHeld, interacting, pendingReturn, viewMode, trackerConfig,
        locatorNavigationActive, cancelReturn, finishReturn, onSelectView, region, request, worldOpen]);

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
            position: [packet.gameX, packet.gameY, packet.gameZ],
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
        preferences: (sceneRef.current?.trackerBinding === binding ? sceneRef.current.trackerPreferences :
            preferences.current?.binding === binding ? preferences.current.view : undefined),
    }), [follow, centerOnPosition, returnId, viewMode, binding, region]);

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
        const canCommitLocator = () => {
            const { lastPosition: live, previousPosition, positionBinding } = useLocatorStore.getState();
            const source = locatorSource.current;
            if (!live || !source || live.mapId !== source.packet.mapId || live.levelId !== source.packet.levelId ||
                (positionBinding !== null ? positionBinding !== source.binding : live === stalePacket.current) ||
                bindingKey(readEFTrackerConf(), useAuthStore.getState().sessionOwnerVersion) !== source.binding ||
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
        void Promise.all([loadRegion(request, abort.signal, prepared), markers]).then(async ([region, points]) => {
            if (abort.signal.aborted) return;
            let locator = locatorArrival();
            while (locator && !abort.signal.aborted && interacting() && canCommitLocator()) await awaitInteraction();
            if (discardInvalidLocator(locator)) return;
            const activeScene = sceneRef.current;
            const world = worldRef.current;
            let view: RegionView | undefined;
            if (world && !locator) {
                setNavigating(true);
                await world.enter(region.subregion, abort.signal);
                if (abort.signal.aborted) return;
            } else if (activeScene && activeScene.level !== region.level) {
                if (!locator && !locatorNavigationActive()) {
                    const snapshot = activeScene.snapshotRememberedView();
                    if (snapshot) useViewState.getState().saveLayerView(snapshot);
                }
                setNavigating(true);
                view = await activeScene.navigate(region, request, abort.signal);
                if (abort.signal.aborted) return;
            }
            locator = locatorArrival();
            while (locator && !abort.signal.aborted && interacting() && canCommitLocator()) await awaitInteraction();
            if (discardInvalidLocator(locator)) return;
            const saved = locator || activeScene || world || request.pointId ? undefined : useViewState.getState().getLayerView(region.subregion);
            const remembered = saved?.level === region.level ? saved.view : undefined;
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
            writeLayerLocation({ regionKey: region.regionKey, subregionKey: region.subregion, pointId }, 'region');
            setElevation(null);
            setFloor({ id: restoredFloor, explicit: !locator && !tracking });
            // Publishing a loaded region replaces the scene, including after a retry.
            if (!locator || !returnIntent.current) setActiveReturnId(0);
            setNavigating(false);
            setWorldRegionKey(undefined);
            setCurrent({ region, destination: request, pointId, view, remembered: remembered && { ...remembered, floor: restoredFloor } });
        }).catch((reason: Error) => {
            if (!abort.signal.aborted) {
                const locator = locatorArrival();
                if (discardInvalidLocator(locator)) return;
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
    }, [request, attempt, interacting, locatorNavigationActive, onRememberMode]);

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
            if (current) {
                const saved = sceneRef.current?.snapshotRememberedView() ??
                    useViewState.getState().getLayerView(current.region.subregion);
                if (saved?.level === current.region.level) {
                    const { view } = saved;
                    const floor = current.region.floors.some(({ number }) => number === view.floor) ? view.floor : null;
                    setCurrent((item) => item?.region === current.region ? { ...item, remembered: { ...view, floor } } : item);
                }
            }
        } else if (!current) {
            if (index.current) openRegion(scope, index.current, true);
            else pendingRegion.current = { scope, replace: true };
            return;
        } else if (worldOpen && current.remembered) {
            setFloor({ id: current.remembered.floor, explicit: true });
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
        setFloor({ id: null, explicit: true });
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

    return <div className={styles.surface} ref={surface}>
        {worldRegionKey ? <WorldCanvas key={worldRegionKey} mode={worldMode} regionKey={worldRegionKey}
            startRegion={current?.region.subregion ?? entryScope.subregionKey ?? undefined}
            busy={Boolean(request && !error)} error={error}
            onEnter={selectRegion} onScene={setActiveWorld} onRegions={setOverviewRegions} onHover={setHoveredArea} /> :
        <LayersCanvas key={current?.region.level} region={current?.region} arrival={current?.destination.arrival} pointId={current?.pointId}
            view={current?.view} remembered={current?.remembered} navigating={navigating} floor={floor} floorExplicit={floorExplicit} onFloor={handleCanvasFloor}
            elevation={elevation} onElevation={selectElevation} onTravel={travel}
            trackerSample={trackerSample} trackerView={trackerView} onTrackerDetach={detach}
            onSceneReady={setActiveScene} error={error} retry={() => setAttempt((n) => n + 1)} />}
    </div>;
}
