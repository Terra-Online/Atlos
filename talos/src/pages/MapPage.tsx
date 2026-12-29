import { useCallback, useMemo, useState, useEffect, useRef, StrictMode, type CSSProperties } from 'react';
import ErrorBoundary from '@/component/shared/ErrorBoundary';
import { useModuleImport, useRetryImport } from '@/lib/dom/useRetryImport';
import type L from 'leaflet';
import { loadPlanar } from '@/pages/map/loadPlanar';
import { layerWarmup, loadLayers } from '@/pages/map/loadLayers';
import UIOverlay from '@/pages/uiOverlay/UIOverlay';
import SideBar from '@/pages/sideBar/sideBar';
import DomainBanner from '@/pages/domain/domain';
import LocatorBanner from '@/pages/locator/LocatorBanner';
// Critical locator recovery UI: keep it in the entry bundle so policy errors cannot be blocked by a missing chunk.
import LocationAuth from '@/pages/locator/LocationAuth';
import EndfieldBindingHost from '@/pages/locator/EndfieldBindingHost';
import { MetaHelper } from '@/pages/MetaHelper';

import { useSidebarOpen, useSidebarWidth } from '@/store/uiPrefs';
import { useDevice } from '@/platform/device';
import { getAppDocument } from '@/platform/pictureInPicture';
import { isTouchDevice } from '@/platform/platform';
import { useKeyboardShortcuts } from '@/pages/settings/useShortcuts';
import { useLocator } from '@/pages/map/useLocator';
import { useHeatmap } from '@/pages/heatmap/useHeatmap';
import { noScenes, type Scene } from '@/services/heatmap/scenes';
import { useIsUserGuideOpen } from '@/store/uiPrefs';
import { useHasPendingWelcomeGuide } from '@/store/userGuide';
import { useLocatorStore } from '@/store/locator';
import { useUIVisibility } from '@/component/shared/siteShell/useUIVisibility';
import { observeProgressStorage } from '@/store/userRecord';
import { useHistoryStore } from '@/store/history';
import useRegion from '@/store/region';
import { activePlanarView, resolveLayerMode, resolveRegionView, useLayerStore } from '@/store/layer';
import { useMarkerStore } from '@/store/marker';
import { applyPlanarView, readMapView } from '@/services/routing/entry';
import { readMapHistory, restoreMapEntry, supportedMapView, writeMapHistory, type MapScope, type MapView, type PreviewMode } from '@/services/routing/mapView';
import { layerEntryScope } from '@/services/map/layerEntry';
import { getSubregionView } from '@/services/map/subregionArea';
import { preloadMapTiles } from '@/services/map/preload';
import { MapControls } from '../../apps/layers/src/components/controls/MapControls';
import type { LayerChrome } from '../../apps/layers/src/components/surface/LayerSurface';
import { useTranslateUI } from '@/locale';
import mapStyles from '@/pages/map/Map.module.scss';

const loadUserGuide = () => import('@/pages/userGuide/UserGuide');
const LANDSCAPE_LAYERS_MAX_HEIGHT = 500;
const HEATMAP_VIEWER_ENABLED = import.meta.env.VITE_HEATMAP_VIEWER === '1' || import.meta.env.VITE_HEATMAP_VIEWER === 'true';
const resolveLayersRegionView = (regionKey: string) => resolveRegionView(regionKey, 'layers');
function rememberLayerMode(regionKey: string, mode: PreviewMode) {
    const { setRegionView, setLayerMode } = useLayerStore.getState();
    setRegionView(regionKey, 'layers');
    setLayerMode(regionKey, mode);
}

function SurfaceLoading({ failed = false }: { failed?: boolean }) {
    const t = useTranslateUI();
    return <div role="status" className={mapStyles.surfaceLoading}>{failed
        ? <button type="button" onClick={() => window.location.reload()}>{t('common.reloadPage')}</button>
        : t('common.loading')}</div>;
}

declare global {
    interface Window {
        __TALOS_DEV__?: {
            map?: L.Map;
            mapCore?: unknown;
        };
    }
}

interface MapPageProps {
    initialLayerScope?: MapScope;
    initialWarmup?: ReturnType<typeof layerWarmup>;
    initialPlanar?: Awaited<ReturnType<typeof loadPlanar>>;
}

function MapPage({ initialLayerScope, initialWarmup, initialPlanar }: MapPageProps) {
    useEffect(() => observeProgressStorage(() => useHistoryStore.getState().clear()), []);
    // Use persisted sidebar open state as the single source of truth
    const isSidebarOpen = useSidebarOpen();
    const sidebarWidth = useSidebarWidth();
    const { isDesktop, isMobile, isPictureInPicture, width, height } = useDevice();
    const initialGuideMobile = useRef(isMobile).current;
    const [layerScope, setLayerScope] = useState(initialLayerScope);
    const [layerVisit, setLayerVisit] = useState(0);
    const [layerChrome, setLayerChrome] = useState<LayerChrome>();
    const [mapInstance, setMapInstance] = useState<L.Map | undefined>(
        undefined,
    );
    const isLayers = layerScope !== undefined;
    const [showHeatmap, setShowHeatmap] = useState(false);
    const heatmapEnabled = HEATMAP_VIEWER_ENABLED && showHeatmap;
    const [planarHeatmapScenes, setPlanarHeatmapScenes] = useState<readonly Scene[]>(noScenes);
    const layerHeatmapScene = layerChrome?.heatmapScene;
    const layerHeatmapScenes = useMemo(() => (layerHeatmapScene ? [layerHeatmapScene] : noScenes), [layerHeatmapScene]);
    const heatmapScenes = isLayers ? layerHeatmapScenes : planarHeatmapScenes;
    const heatmap = useHeatmap(heatmapEnabled ? heatmapScenes : noScenes);
    const { value: loadedPlanar, failed } = useModuleImport(loadPlanar, !isLayers && !initialPlanar);
    const planar = initialPlanar ?? loadedPlanar;
    const [warmup] = useState(() => initialWarmup ?? layerWarmup());
    const { value: loadedLayers, failed: layersFailed } = useModuleImport(loadLayers, isLayers && !warmup.surface);
    const layers = warmup.surface ?? loadedLayers;
    useEffect(() => () => warmup.clear(), [warmup]);
    const prepareLayers = useCallback((scope?: MapScope, action?: 'press') => {
        if (!scope) return warmup.hint();
        warmup.hint({ ...layerEntryScope(scope, mapInstance), layerMode: resolveLayerMode(scope.regionKey) }, action);
    }, [warmup, mapInstance]);
    const cancelTileWarmup = useRef<() => void>(undefined);
    useEffect(() => () => cancelTileWarmup.current?.(), []);
    const compactLayers = isLayers && (isMobile || (
        !isPictureInPicture && width > height && height <= LANDSCAPE_LAYERS_MAX_HEIGHT && isTouchDevice() &&
        Boolean(getAppDocument().defaultView?.matchMedia?.('(pointer: coarse) and (hover: none)').matches)
    ));
    const activateView = useCallback((view: MapView, scope: MapScope, remember: boolean, syncLayerScope = false) => {
        cancelTileWarmup.current?.();
        cancelTileWarmup.current = undefined;
        if (view === 'layers') {
            const mode = scope.pointId ? 'region' : resolveLayerMode(scope.regionKey, scope.layerMode);
            if (!syncLayerScope) warmup.select({ ...scope, layerMode: mode });
            useLayerStore.getState().setRegionView(scope.regionKey, view, remember);
            if (remember) useLayerStore.getState().setLayerMode(scope.regionKey, mode);
            const subregionKey = mode === 'region' ? scope.subregionKey : null;
            if (!syncLayerScope && scope.regionKey !== useRegion.getState().currentRegionKey) {
                useMarkerStore.setState({ currentActivePoint: null, commentOpenRequest: null, imageOpenRequest: null });
            }
            useRegion.setState({ currentRegionKey: scope.regionKey, currentSubregionKey: subregionKey, subregionSwitchRequest: null });
            useMarkerStore.getState().setVisibleSubregionKey(subregionKey);
            if (!syncLayerScope) useMarkerStore.getState().setFilterKeys(['tp_point'], true);
            setMapInstance(undefined);
            if (import.meta.env.DEV) delete window.__TALOS_DEV__?.map;
            setLayerScope({ ...scope, layerMode: mode });
            if (!syncLayerScope) {
                setLayerChrome(undefined);
                setLayerVisit((visit) => visit + 1);
            }
        } else {
            warmup.leave();
            const { currentRegionKey, currentSubregionKey } = useRegion.getState();
            const { currentActivePoint: point, visibleSubregionKey } = useMarkerStore.getState();
            if (point && (currentRegionKey !== scope.regionKey ||
                (scope.subregionKey && scope.subregionKey !== point.subregId))) {
                useMarkerStore.setState({ currentActivePoint: null, commentOpenRequest: null, imageOpenRequest: null });
            }
            // Changing the tiles on a live map must not recenter a selected subregion.
            const sameScope = currentRegionKey === scope.regionKey &&
                (currentSubregionKey ?? visibleSubregionKey) === scope.subregionKey;
            applyPlanarView(view, !isLayers && sameScope ? undefined : scope, remember);
            if (isLayers) {
                if (!planar) void loadPlanar().catch(() => undefined);
                const camera = getSubregionView(scope.regionKey, scope.subregionKey);
                if (camera && !scope.pointId && useLocatorStore.getState().viewMode === 'off') {
                    cancelTileWarmup.current = preloadMapTiles(scope.regionKey, camera, 'high');
                }
            }
            setLayerScope(undefined);
        }
    }, [isLayers, planar, warmup]);
    const syncRegionScope = useCallback((scope: MapScope) => {
        activateView('layers', scope, false, true);
    }, [activateView]);
    const selectView = useCallback((view: MapView, scope: MapScope, replace = false) => {
        const available = supportedMapView(scope.regionKey, view);
        const { currentRegionKey, currentSubregionKey } = useRegion.getState();
        const destination = available === 'layers'
            ? {
                ...layerEntryScope(scope, !isLayers && currentRegionKey === scope.regionKey ? mapInstance : undefined),
                layerMode: scope.pointId ? 'region' : resolveLayerMode(scope.regionKey, scope.layerMode),
            }
            : scope;
        if (replace) {
            writeMapHistory(available, destination);
        } else {
            const previous = isLayers ? 'layers' : activePlanarView(currentRegionKey);
            const saved = isLayers ? readMapHistory(window.history.state)?.scope ?? layerScope : undefined;
            const previousScope: MapScope = {
                regionKey: currentRegionKey,
                subregionKey: currentSubregionKey ?? useMarkerStore.getState().visibleSubregionKey,
            };
            if (saved?.regionKey === previousScope.regionKey) {
                Object.assign(previousScope, saved);
            }
            writeMapHistory(previous, previousScope);
            if (available !== previous || destination.regionKey !== previousScope.regionKey ||
                destination.subregionKey !== previousScope.subregionKey || destination.pointId !== previousScope.pointId ||
                destination.layerMode !== previousScope.layerMode) {
                writeMapHistory(available, destination, false);
            }
        }
        activateView(available, destination, !replace);
    }, [activateView, isLayers, layerScope, mapInstance]);
    useEffect(() => {
        const restore = (event: PopStateEvent) => {
            const restored = restoreMapEntry(window.location, event.state);
            const explicit = restored.explicit;
            const entry = restored.entry;
            const { currentRegionKey, currentSubregionKey } = useRegion.getState();
            const scope = explicit ?? entry?.scope ?? { regionKey: currentRegionKey, subregionKey: currentSubregionKey };
            const view = supportedMapView(scope.regionKey, entry?.view ?? readMapView(window.location));
            const destination: MapScope = view === 'layers'
                ? { ...scope, layerMode: scope.pointId || explicit?.subregionKey
                    ? 'region' : resolveLayerMode(scope.regionKey, scope.layerMode) }
                : scope;
            writeMapHistory(view, destination);
            activateView(view, destination, false);
        };
        window.addEventListener('popstate', restore);
        return () => window.removeEventListener('popstate', restore);
    }, [activateView]);
    useEffect(() => {
        if (isLayers) return;
        return useRegion.subscribe((state, previous) => {
            if (state.currentRegionKey === previous.currentRegionKey) return;
            const entry = readMapHistory(window.history.state);
            if (entry?.scope.regionKey === state.currentRegionKey) return;
            // Locator and shared-point navigation can move the planar map directly.
            const view = activePlanarView(state.currentRegionKey);
            useLayerStore.getState().setRegionView(state.currentRegionKey, view, false);
            writeMapHistory(view, {
                regionKey: state.currentRegionKey, subregionKey: state.currentSubregionKey,
            });
        });
    }, [isLayers]);
    const {
        shortcutDocument,
        showVisibilityControl,
        showUI,
        uiVisible,
        toggleUI,
    } = useUIVisibility();
    const [shouldLoadUserGuide, setShouldLoadUserGuide] = useState(false);
    const UserGuide = useRetryImport(loadUserGuide, shouldLoadUserGuide)?.default;
    const [userGuideReady, setUserGuideReady] = useState(false);
    const isUserGuideOpen = useIsUserGuideOpen();
    // Direct diorama links open on a separate origin. Leave its guide progress untouched.
    const hasPendingWelcomeGuide = useHasPendingWelcomeGuide(initialGuideMobile) &&
        initialGuideMobile === isMobile && !initialLayerScope?.pointId;
    const locatorAuthOpen = useLocatorStore((state) => state.authOpen);

    // Keyboard shortcuts & map multi-select
    useKeyboardShortcuts(mapInstance ?? layerChrome?.zoom, shortcutDocument, { showUI });
    useLocator(mapInstance, isLayers, planar?.bindPlanarLocator);

    useEffect(() => {
        // Safari gestures can start on floating UI and body-level portals, not
        // only on Leaflet. Capture them before child handlers can hand a
        // multi-touch sequence back to the browser.
        const preventBrowserZoom = (event: Event) => event.preventDefault();
        const preventMultiTouchBrowserZoom = (event: TouchEvent) => {
            if (event.touches.length > 1) event.preventDefault();
        };
        const listenerOptions: AddEventListenerOptions = {
            capture: true,
            passive: false,
        };

        document.addEventListener(
            'gesturestart',
            preventBrowserZoom,
            listenerOptions,
        );
        document.addEventListener(
            'gesturechange',
            preventBrowserZoom,
            listenerOptions,
        );
        document.addEventListener(
            'touchmove',
            preventMultiTouchBrowserZoom,
            listenerOptions,
        );

        return () => {
            document.removeEventListener(
                'gesturestart',
                preventBrowserZoom,
                listenerOptions,
            );
            document.removeEventListener(
                'gesturechange',
                preventBrowserZoom,
                listenerOptions,
            );
            document.removeEventListener(
                'touchmove',
                preventMultiTouchBrowserZoom,
                listenerOptions,
            );
        };
    }, []);

    useEffect(() => {
        if (shouldLoadUserGuide) return;
        if (isUserGuideOpen) {
            setShouldLoadUserGuide(true);
            return;
        }
        if (!hasPendingWelcomeGuide) return;

        const id = globalThis.setTimeout(() => setShouldLoadUserGuide(true), 0);
        return () => globalThis.clearTimeout(id);
    }, [hasPendingWelcomeGuide, isUserGuideOpen, shouldLoadUserGuide]);

    // Track previous sidebar state to detect actual toggles
    const prevSidebarOpenRef = useRef(isSidebarOpen);

    // Desktop: pan map when sidebar toggles to keep visible center stable
    useEffect(() => {
        if (!mapInstance || !isDesktop) return;
        const prevOpen = prevSidebarOpenRef.current;
        prevSidebarOpenRef.current = isSidebarOpen;
        if (prevOpen === isSidebarOpen) return; // no actual toggle

        // Only pan when zoomed in beyond 1.5; at wide views it's unnecessary
        const currentZoom = mapInstance.getZoom();
        if (currentZoom <= 1.5) return;

        const opening = isSidebarOpen;
        const dx = opening ? -sidebarWidth / 2 : sidebarWidth / 2;

        mapInstance.panBy([dx, 0], { animate: true, duration: 0.3, easeLinearity: 0.25 });
    }, [isSidebarOpen, sidebarWidth, mapInstance, isDesktop]);

    // onToggle is retained for potential side effects/analytics
    const handleSidebarToggle = (_isOpen: boolean) => {
        // no-op: components read from store directly
    };

    const handleMapReady = useCallback((map: L.Map) => {
        // Leaflet now owns demand and cancellation for the visible tiles.
        cancelTileWarmup.current = undefined;
        setMapInstance(map);

        if (import.meta.env.DEV) {
            window.__TALOS_DEV__ = window.__TALOS_DEV__ ?? {};
            window.__TALOS_DEV__.map = map;
        }
    }, []);

    return (
        <StrictMode>
            <MetaHelper layerPreview={isLayers} />
            {uiVisible && (
                <>
                    <DomainBanner />
                    <LocatorBanner />
                    {locatorAuthOpen && <LocationAuth />}
                    <EndfieldBindingHost />
                </>
            )}
            <div className='app theme-transition-scope' data-map-renderer={isLayers ? 'layers' : 'map'}
                data-map-ui-hidden={!uiVisible} style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}>
                {UserGuide && (
                    <ErrorBoundary>
                        <UserGuide
                            map={mapInstance}
                            visible={uiVisible}
                            onReady={() => setUserGuideReady(true)}
                            keepRegion={isLayers}
                            initialMobile={initialGuideMobile}
                        />
                    </ErrorBoundary>
                )}
                {/* Map layer - always fill the entire window */}
                <ErrorBoundary key={isLayers ? 'layers' : 'map'}>
                    {layerScope ? layers ?
                        <layers.LayerSurface key={layerVisit} compact={compactLayers} graphicsCache={warmup.graphics}
                            entryScope={layerScope} onSelectView={selectView} onChromeChange={setLayerChrome}
                            resolveRegionView={resolveLayersRegionView} onRememberMode={rememberLayerMode} onSyncRegionScope={syncRegionScope}
                            heatmapRaster={heatmapEnabled ? heatmap.rasters[0] : undefined} />
                        : <SurfaceLoading failed={layersFailed} /> : planar ? <planar.Map onMapReady={handleMapReady}
                        heatmap={HEATMAP_VIEWER_ENABLED ? { enabled: heatmapEnabled, onScenes: setPlanarHeatmapScenes, rasters: heatmap.rasters } : undefined} /> : <SurfaceLoading failed={failed} />}
                </ErrorBoundary>
                {/* UI layer - floats over the map */}
                <UIOverlay
                    map={mapInstance}
                    isSidebarOpen={isSidebarOpen}
                    visible={uiVisible}
                    showVisibilityControl={showVisibilityControl}
                    onToggleUI={toggleUI}
                    userGuideReady={userGuideReady || (!isUserGuideOpen && !hasPendingWelcomeGuide)}
                    mapControls={layerScope ? layerChrome?.controls ?? ((sidebarOpen) =>
                        <MapControls sidebarOpen={sidebarOpen} currentRegionKey={layerScope.regionKey}
                            subregion={layerScope.layerMode === 'mesh' || layerScope.layerMode === 'dial' ? null : layerScope.subregionKey}
                            floor={null} onSelectView={selectView}
                            onSelectRegion={(regionKey, subregion) => selectView(resolveLayersRegionView(regionKey), {
                                regionKey, subregionKey: subregion ?? null, layerMode: subregion ? 'region' : undefined,
                            })} />) : undefined}
                    mapLegend={isLayers ? layerChrome?.legend : undefined}
                    compactLayers={compactLayers}
                    layerOverview={isLayers && layerChrome?.overview}
                    onSelectView={selectView}
                    onPrepareLayers={prepareLayers}
                    zoom={isLayers ? layerChrome?.zoom : undefined}
                    heatmapControls={HEATMAP_VIEWER_ENABLED ? { enabled: showHeatmap, onToggle: setShowHeatmap, heatmap } : undefined}
                />
                {/* Sidebar layer - floats over the map */}
                {!compactLayers && <SideBar
                    // map={mapInstance}
                    currentRegion={null}
                    onToggle={handleSidebarToggle}
                    visible={uiVisible}
                    clusterDisabled={isLayers}
                    onPreviewLayer={isLayers ? undefined : (scope) => selectView('layers', { ...scope, layerMode: 'region' })}
                />}
            </div>
        </StrictMode>
    );
}

export default MapPage;
