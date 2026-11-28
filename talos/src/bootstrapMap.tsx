import { createRoot } from 'react-dom/client';
import './styles/global.scss';
import MapPage from './pages/MapPage';

import { fontLoader } from './locale/fontLoader.ts';
import { i18nInitPromise, preloadMapFonts } from '@/locale';
import { loadDevTools } from '@/devtools/loadDevTool';
import { applyUrlParams, resolveInitialRegion, parseUrlState } from '@/services/routing';
import { loadRegionMarkers } from '@/data/marker';
import { preloadMapTiles } from '@/services/map/preload';
import { REGION_DICT } from '@/data/map';
import { getInitialNavigationView, prepareInitialNavigation } from '@/services/map/navigation';
import { applyMapEntry, applyPlanarView, readMapView } from '@/services/routing/entry';
import { hasLayerPreview, readMapHistory, readMapScope, writeMapHistory, type MapView } from '@/services/routing/mapView';
import { PARAM_MAP_VIEW } from '@/services/routing/protocol';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import useViewState from '@/store/viewState';
import { defaultDestination, indexedLayerDestination, isLayerLevel, loadRegion, loadRegionIndex } from '../apps/layers/src/region';
import { layerEntryScope } from '@/services/map/layerEntry';

export async function bootstrapMap(defaultView: MapView = 'map') {
    const params = new URLSearchParams(window.location.search);
    const saved = params.has(PARAM_MAP_VIEW) ? undefined : readMapHistory(window.history.state);
    const requestedView = saved?.view ?? readMapView(window.location, defaultView);
    const scope = readMapScope(params) ?? saved?.scope;
    const { currentRegionKey, currentSubregionKey } = useRegion.getState();
    const layerScope = requestedView === 'layers'
        ? scope ?? layerEntryScope(hasLayerPreview(currentRegionKey)
            ? { regionKey: currentRegionKey, subregionKey: currentSubregionKey }
            : { regionKey: defaultDestination.regionKey, subregionKey: defaultDestination.subregion })
        : undefined;
    const liveLayerScope = layerScope && hasLayerPreview(layerScope.regionKey) ? layerScope : undefined;
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Root element #root was not found');

    if (liveLayerScope) {
        void import('../apps/layers/src/LayerSurface').catch(() => undefined);
        void loadRegionIndex().then(async (available) => {
            if (liveLayerScope.pointId) return;
            const target = indexedLayerDestination(liveLayerScope, available, REGION_DICT[liveLayerScope.regionKey].subregions);
            if (!target) return;
            // The live view must resolve remembered alternate scenes and point links.
            const saved = useViewState.getState().getLayerView(target.subregion);
            if (!saved || !isLayerLevel(saved.level) || saved.level === target.level) await loadRegion(target);
        }).catch(() => undefined);
        useRegion.setState({
            currentRegionKey: liveLayerScope.regionKey,
            currentSubregionKey: liveLayerScope.subregionKey,
            subregionSwitchRequest: null,
        });
        useMarkerStore.getState().setVisibleSubregionKey(liveLayerScope.subregionKey);
        useMarkerStore.getState().setFilterKeys(['tp_point'], true);
        await i18nInitPromise;
        await Promise.allSettled([fontLoader(), preloadMapFonts(liveLayerScope.regionKey)]);
        createRoot(rootElement).render(<MapPage initialLayerScope={liveLayerScope} />);
        return;
    }

    if (layerScope) applyPlanarView('map', layerScope);
    else if (saved && requestedView !== 'layers') applyPlanarView(requestedView, scope);
    else applyMapEntry(window.location);

    // Data and the expected view's original tiles should not wait for UI font
    // registration. Share queries resolve their small index before warming a
    // region; they must not accidentally download the persisted/default one.
    const region = resolveInitialRegion(window.location);
    const resources = region.then((regionId) => {
        void loadRegionMarkers(regionId).catch(() => undefined);
        const state = parseUrlState(window.location);
        if (!state.pointId && !state.pointToken && !state.typeKey) {
            preloadMapTiles(regionId, state.coordinate && state.regionKey === regionId
                ? { lat: state.coordinate[0], lng: state.coordinate[1], zoom: state.zoom ?? REGION_DICT[regionId].initialZoom }
                : undefined);
        }
        return regionId;
    });
    await i18nInitPromise;

    // Apply URL parameters to set initial state
    await applyUrlParams();
    await prepareInitialNavigation().catch((error: unknown) => console.warn('Initial navigation preparation unavailable:', error));
    const initial = getInitialNavigationView();
    if (initial?.kind === 'point') preloadMapTiles(initial.regionId, initial.view);

    await fontLoader();
    // The first visible map labels and controls use complete native fonts.
    // Resource downloads above have been progressing during this preparation.
    await preloadMapFonts(await resources).catch((error: unknown) => console.warn('Initial map fonts unavailable:', error));

    if (saved || layerScope || params.has(PARAM_MAP_VIEW)) {
        const { currentRegionKey, currentSubregionKey } = useRegion.getState();
        writeMapHistory(requestedView === 'layers' ? 'map' : requestedView,
            { regionKey: currentRegionKey, subregionKey: currentSubregionKey });
    }
    createRoot(rootElement).render(<MapPage />);
    loadDevTools();
}
