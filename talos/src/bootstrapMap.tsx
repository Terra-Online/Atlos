import { createRoot } from 'react-dom/client';
import type { ReactElement } from 'react';
import './styles/global.scss';
import { loadPlanar } from './pages/map/loadPlanar';
import MapPage from './pages/MapPage';
import ReleaseBanner from './component/banner/releaseBanner';

import { fontLoader } from './locale/fontLoader.ts';
import { initTheme } from '@/platform/theme';
import { i18nInitPromise, preloadMapFonts } from '@/locale';
import { loadDevTools } from '@/devtools/loadDevTool';
import { applyUrlParams, resolveInitialRegion, parseUrlState } from '@/services/routing';
import { decodePointIdToken } from '@/services/routing/pointToken';
import { findMarkerById, loadRegionMarkers } from '@/data/marker';
import { preloadMapTiles } from '@/services/map/preload';
import { getSubregionView } from '@/services/map/subregionArea';
import { REGION_DICT } from '@/data/map';
import { getInitialNavigationView, prepareInitialNavigation } from '@/services/map/navigation';
import { applyMapEntry, applyPlanarView, readMapView } from '@/services/routing/entry';
import { hasLayerPreview, readMapHistory, readMapScope, readQueryMapView, readRegionPathScope, supportedMapView, writeMapHistory, type MapView } from '@/services/routing/mapView';
import { readRegionPageCode } from '@/services/routing/path';
import { PARAM_POINT_TOKEN, SUBREGION_TO_REGION_MAP } from '@/services/routing/protocol';
import useRegion from '@/store/region';
import { resolveLayerMode, resolveRegionView, useLayerStore } from '@/store/layer';
import { useMarkerStore } from '@/store/marker';
import useViewState from '@/store/viewState';
import { defaultDestination, indexedLayerDestination, isLayerLevel, loadRegion, loadRegionIndex } from '../apps/layers/src/model/region';
import { layerEntryScope } from '@/services/map/layerEntry';

export async function bootstrapMap(defaultView: MapView = 'map') {
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Root element #root was not found');
    initTheme();
    const root = import.meta.env.PROD ? createRoot(rootElement) : undefined;
    const banner = root && <ReleaseBanner entry={defaultView === 'layers' ? '/layer/' : '/'} />;
    root?.render(<>{banner}</>);
    const renderMap = (page: ReactElement) => {
        if (root) root.render(<>{banner}{page}</>);
        else createRoot(rootElement).render(page);
    };
    const params = new URLSearchParams(window.location.search);
    const pointToken = params.get('pt');
    if (pointToken !== null) {
        if (!params.has(PARAM_POINT_TOKEN)) params.set(PARAM_POINT_TOKEN, pointToken);
        params.delete('pt');
        const url = new URL(window.location.href);
        url.search = params.toString();
        window.history.replaceState(window.history.state, '', url);
    }
    const urlState = parseUrlState(window.location);
    const queryView = readQueryMapView(params);
    const urlView = readMapView(window.location);
    const planarHome = defaultView === 'map' && !queryView && window.location.pathname === '/' && urlView === 'map';
    // /r/{code}/ is a published map address. A remembered Layers or satellite
    // preference must not replace it unless the URL asks for that view.
    const regionPage = Boolean(readRegionPageCode(window.location.pathname)) && !queryView;
    let queryScope = readMapScope(params) ?? readRegionPathScope(window.location.pathname);
    const hasPointDestination = Boolean(urlState.pointId || urlState.pointToken || urlState.typeKey);
    const hasDestination = Boolean(queryScope || hasPointDestination || urlState.coordinate);
    const historyEntry = queryView || hasDestination ? undefined : readMapHistory(window.history.state);
    const saved = planarHome && historyEntry?.view !== 'map' ? undefined : historyEntry;
    const { currentRegionKey, currentSubregionKey } = useRegion.getState();
    const { satellite, regionViews } = useLayerStore.getState();
    const regionKey = queryScope?.regionKey ?? currentRegionKey;
    const fallback = planarHome || regionPage || hasPointDestination || urlState.coordinate || defaultView !== 'map'
        ? defaultView : resolveRegionView(regionKey, satellite ? 'satellite' : 'map');
    const requestedView = saved?.view ?? queryView ?? (urlView === 'map' ? fallback : urlView);
    if (requestedView === 'layers' && !queryScope?.pointId && (urlState.pointId || urlState.pointToken)) {
        const id = (urlState.pointToken && decodePointIdToken(urlState.pointToken)) || urlState.pointId;
        const point = id ? await findMarkerById(id).catch(() => undefined) : undefined;
        const pointRegion = point && SUBREGION_TO_REGION_MAP[point.subregId];
        if (point && pointRegion) queryScope = { regionKey: pointRegion, subregionKey: point.subregId, pointId: point.id };
    }
    const scope = queryScope ?? saved?.scope;
    const layerScope = requestedView === 'layers'
        ? scope ?? layerEntryScope(hasLayerPreview(currentRegionKey)
            ? { regionKey: currentRegionKey, subregionKey: currentSubregionKey }
            : { regionKey: defaultDestination.regionKey, subregionKey: defaultDestination.subregion })
        : undefined;
    const liveLayerScope = layerScope && hasLayerPreview(layerScope.regionKey) ? layerScope : undefined;
    if (liveLayerScope) {
        const mode = liveLayerScope.pointId || (queryScope?.subregionKey && !saved) ? 'region' :
            resolveLayerMode(liveLayerScope.regionKey, liveLayerScope.layerMode);
        const destination = { ...liveLayerScope, ...(mode !== 'region' || liveLayerScope.layerMode ? { layerMode: mode } : {}) };
        void import('../apps/layers/src/components/surface/LayerSurface').catch(() => undefined);
        void loadRegionIndex().then(async (available) => {
            if (liveLayerScope.pointId || mode !== 'region') return;
            const views = useViewState.getState();
            const saved = liveLayerScope.subregionKey ? views.getLayerView(liveLayerScope.subregionKey) :
                views.getRegionLayerView(liveLayerScope.regionKey);
            const recentSubregion = saved && available[saved.subregionKey] ? saved.subregionKey : null;
            const target = indexedLayerDestination({ ...liveLayerScope, subregionKey: liveLayerScope.subregionKey ?? recentSubregion },
                available, REGION_DICT[liveLayerScope.regionKey].subregions);
            if (!target) return;
            // The live view must resolve remembered alternate scenes and point links.
            if (!saved || saved.subregionKey !== target.subregion || !isLayerLevel(saved.level) || saved.level === target.level) {
                await loadRegion(target);
            }
        }).catch(() => undefined);
        useLayerStore.getState().setRegionView(liveLayerScope.regionKey, 'layers',
            (!liveLayerScope.pointId && !saved) || regionViews[liveLayerScope.regionKey] === undefined);
        if (queryScope?.subregionKey && !liveLayerScope.pointId) useLayerStore.getState().setLayerMode(liveLayerScope.regionKey, 'region');
        const subregionKey = mode === 'region' ? liveLayerScope.subregionKey : null;
        useRegion.setState({
            currentRegionKey: liveLayerScope.regionKey,
            currentSubregionKey: subregionKey,
            subregionSwitchRequest: null,
        });
        useMarkerStore.getState().setVisibleSubregionKey(subregionKey);
        useMarkerStore.getState().setFilterKeys(['tp_point'], true);
        writeMapHistory('layers', destination);
        await i18nInitPromise;
        await Promise.allSettled([fontLoader(), preloadMapFonts(liveLayerScope.regionKey)]);
        renderMap(<MapPage initialLayerScope={destination} />);
        return;
    }

    const planar = loadPlanar().catch(() => undefined);
    const planarView = requestedView === 'layers' ? 'map' : requestedView;
    if (saved && !layerScope) {
        // History identifies the last scope. Only a URL destination should recenter on entry.
        useRegion.setState({
            currentRegionKey: saved.scope.regionKey,
            currentSubregionKey: saved.scope.subregionKey,
            subregionSwitchRequest: null,
        });
        useLayerStore.getState().setRegionView(saved.scope.regionKey, planarView, false);
    } else if (layerScope || scope || queryView) {
        applyPlanarView(planarView, layerScope ?? scope, false);
    } else if (planarHome || regionViews[regionKey] || urlView !== 'map') {
        useLayerStore.getState().setRegionView(regionKey, planarView, false);
    } else applyMapEntry(window.location);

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
                : getSubregionView(regionId, useRegion.getState().subregionSwitchRequest));
        }
        return regionId;
    });
    await i18nInitPromise;

    // Apply URL parameters to set initial state
    await applyUrlParams();
    const activeRegionKey = useRegion.getState().currentRegionKey;
    // The home default applies only to this visit. View switches still use the saved preference.
    const rememberPlanar = !planarHome && ((!hasPointDestination && !urlState.coordinate && !saved) ||
        regionViews[activeRegionKey] === undefined);
    useLayerStore.getState().setRegionView(activeRegionKey, planarView, rememberPlanar);
    await prepareInitialNavigation().catch((error: unknown) => console.warn('Initial navigation preparation unavailable:', error));
    const initial = getInitialNavigationView();
    if (initial?.kind === 'point') preloadMapTiles(initial.regionId, initial.view);

    await fontLoader();
    // The first visible map labels and controls use complete native fonts.
    // Resource downloads above have been progressing during this preparation.
    await preloadMapFonts(await resources).catch((error: unknown) => console.warn('Initial map fonts unavailable:', error));

    if (historyEntry || scope || queryView || hasDestination || planarView === 'satellite') {
        const { currentRegionKey, currentSubregionKey } = useRegion.getState();
        writeMapHistory(supportedMapView(currentRegionKey, planarView),
            { regionKey: currentRegionKey, subregionKey: currentSubregionKey });
    }
    renderMap(<MapPage initialPlanar={await planar} />);
    loadDevTools();
}
