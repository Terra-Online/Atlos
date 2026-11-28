import { lazy, Suspense, useCallback, useState, useEffect, useRef, StrictMode, type CSSProperties } from 'react';
import ErrorBoundary from '@/component/shared/ErrorBoundary';
import { useRetryImport } from '@/lib/dom/useRetryImport';
import L from 'leaflet';


import Map from '@/pages/map/Map';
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
import { useKeyboardShortcuts } from '@/pages/settings/useShortcuts';
import { useMapMultiSelect } from '@/services/map/selection/useMapMultiSelect';
import { useLocator } from '@/pages/map/useLocator';
import { useIsUserGuideOpen } from '@/store/uiPrefs';
import { useHasPendingWelcomeGuide } from '@/store/userGuide';
import { useLocatorStore } from '@/store/locator';
import { useUIVisibility } from '@/pages/uiOverlay/useUIVisibility';
import { observeProgressStorage } from '@/store/userRecord';
import { useHistoryStore } from '@/store/history';
import useRegion from '@/store/region';
import { useLayerStore } from '@/store/layer';
import { useMarkerStore } from '@/store/marker';
import { applyPlanarView, readMapView } from '@/services/routing/entry';
import { hasLayerPreview, readMapHistory, readMapScope, writeMapHistory, type MapScope, type MapView } from '@/services/routing/mapView';
import { hasSatelliteTiles } from '@/services/map/tileCoverage';
import { layerEntryScope } from '@/services/map/layerEntry';
import type { LayerChrome } from '../../apps/layers/src/LayerSurface';
import { useTranslateUI } from '@/locale';
import mapStyles from '@/pages/map/Map.module.scss';

const loadUserGuide = () => import('@/pages/userGuide/UserGuide');
const loadLayerSurface = () => import('../../apps/layers/src/LayerSurface');
const LayerSurface = lazy(loadLayerSurface);
const prepareLayers = () => { void loadLayerSurface().catch(() => undefined); };
const pendingLayerControls = () => null;

function LayerLoading() {
    const t = useTranslateUI();
    return <div role="status" className={mapStyles.surfaceLoading}>{t('common.loading')}</div>;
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
}

function MapPage({ initialLayerScope }: MapPageProps) {
    useEffect(() => observeProgressStorage(() => useHistoryStore.getState().clear()), []);
    // Use persisted sidebar open state as the single source of truth
    const isSidebarOpen = useSidebarOpen();
    const sidebarWidth = useSidebarWidth();
    const { isDesktop, isMobile } = useDevice();
    const initialGuideMobile = useRef(isMobile).current;
    const [layerScope, setLayerScope] = useState(initialLayerScope);
    const [layerChrome, setLayerChrome] = useState<LayerChrome>();
    const [mapInstance, setMapInstance] = useState<L.Map | undefined>(
        undefined,
    );
    const isLayers = layerScope !== undefined;
    const activateView = useCallback((view: MapView, scope: MapScope) => {
        if (view === 'layers') {
            useMarkerStore.getState().setFilterKeys(['tp_point'], true);
            setMapInstance(undefined);
            if (import.meta.env.DEV) delete window.__TALOS_DEV__?.map;
            setLayerScope(scope);
        } else {
            const { currentRegionKey, currentSubregionKey } = useRegion.getState();
            const { currentActivePoint: point, visibleSubregionKey } = useMarkerStore.getState();
            if (point && (currentRegionKey !== scope.regionKey ||
                (scope.subregionKey && scope.subregionKey !== point.subregId))) {
                useMarkerStore.setState({ currentActivePoint: null, commentOpenRequest: null, imageOpenRequest: null });
            }
            // Changing the tiles on a live map must not recenter a selected subregion.
            const sameScope = currentRegionKey === scope.regionKey &&
                (currentSubregionKey ?? visibleSubregionKey) === scope.subregionKey;
            applyPlanarView(view, !isLayers && sameScope ? undefined : scope);
            setLayerScope(undefined);
        }
    }, [isLayers]);
    const selectView = useCallback((view: MapView, scope: MapScope, replace = false) => {
        const destination = view === 'layers' && !isLayers && !scope.pointId ? layerEntryScope(scope, mapInstance) : scope;
        const available = view === 'layers' && !hasLayerPreview(destination.regionKey) ||
            view === 'satellite' && !hasSatelliteTiles(destination.regionKey) ? 'map' : view;
        if (replace) {
            writeMapHistory(available, destination);
        } else {
            const { currentRegionKey, currentSubregionKey } = useRegion.getState();
            const { satellite, currentLayer } = useLayerStore.getState();
            const previous = isLayers ? 'layers' :
                satellite && currentLayer === 'M' && hasSatelliteTiles(currentRegionKey) ? 'satellite' : 'map';
            const saved = isLayers ? readMapHistory(window.history.state)?.scope ?? layerScope : undefined;
            const previousScope: MapScope = {
                regionKey: currentRegionKey,
                subregionKey: currentSubregionKey ?? useMarkerStore.getState().visibleSubregionKey,
            };
            if (saved?.regionKey === previousScope.regionKey && saved.subregionKey === previousScope.subregionKey) {
                previousScope.pointId = saved.pointId;
            }
            writeMapHistory(previous, previousScope);
            if (available !== previous || destination.regionKey !== previousScope.regionKey ||
                destination.subregionKey !== previousScope.subregionKey || destination.pointId !== previousScope.pointId) {
                writeMapHistory(available, destination, false);
            }
        }
        activateView(available, destination);
    }, [activateView, isLayers, layerScope, mapInstance]);
    useEffect(() => {
        const restore = (event: PopStateEvent) => {
            const entry = readMapHistory(event.state);
            const scope = entry?.scope ?? readMapScope(new URLSearchParams(window.location.search));
            if (!scope) return;
            const view = entry?.view ?? readMapView(window.location);
            activateView(view === 'layers' && !hasLayerPreview(scope.regionKey) ? 'map' : view, scope);
        };
        window.addEventListener('popstate', restore);
        return () => window.removeEventListener('popstate', restore);
    }, [activateView]);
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
    const hasPendingWelcomeGuide = useHasPendingWelcomeGuide(initialGuideMobile) && initialGuideMobile === isMobile;
    const locatorAuthOpen = useLocatorStore((state) => state.authOpen);

    // Keyboard shortcuts & map multi-select
    useKeyboardShortcuts(mapInstance ?? layerChrome?.zoom, shortcutDocument, { showUI });
    useMapMultiSelect(mapInstance);
    useLocator(mapInstance, isLayers);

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
                    {layerScope ? <Suspense fallback={<LayerLoading />}>
                        <LayerSurface key={layerScope.regionKey + ':' + layerScope.subregionKey + ':' + (layerScope.pointId ?? '')}
                            entryScope={layerScope} onSelectView={selectView} onChromeChange={setLayerChrome} />
                    </Suspense> : <Map onMapReady={handleMapReady} />}
                </ErrorBoundary>
                {/* UI layer - floats over the map */}
                <UIOverlay
                    map={mapInstance}
                    isSidebarOpen={isSidebarOpen}
                    visible={uiVisible}
                    showVisibilityControl={showVisibilityControl}
                    onToggleUI={toggleUI}
                    userGuideReady={userGuideReady || (!isUserGuideOpen && !hasPendingWelcomeGuide)}
                    mapControls={isLayers ? layerChrome?.controls ?? pendingLayerControls : undefined}
                    mapLegend={isLayers ? layerChrome?.legend : undefined}
                    showScopeIndicator={!isLayers || !layerChrome?.overview}
                    onSelectView={selectView}
                    onPrepareLayers={prepareLayers}
                    zoom={isLayers ? layerChrome?.zoom : undefined}
                />
                {/* Sidebar layer - floats over the map */}
                <SideBar
                    // map={mapInstance}
                    currentRegion={null}
                    onToggle={handleSidebarToggle}
                    visible={uiVisible}
                    clusterDisabled={isLayers}
                    onPreviewLayer={isLayers ? undefined : (scope) => selectView('layers', scope)}
                />
            </div>
        </StrictMode>
    );
}

export default MapPage;
