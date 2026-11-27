import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import MapPage from '@/pages/MapPage';
import { i18nInitPromise, preloadMapFonts } from '@/locale';
import { fontLoader } from '@/locale/fontLoader';
import { loadSubregionMarkers } from '@/data/marker';
import { REGION_DICT } from '@/data/map';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import { hasLayerPreview, readMapScope } from '@/services/routing/mapView';
import hakoniwaIcon from '@/assets/logos/_Hakoniwa.svg?url';
import '@/styles/global.scss';
import { defaultDestination, loadRegion, loadRegionIndex, type Destination, type Region, type RegionIndex } from './region';
import { LayersCanvas } from './LayersCanvas';
import { MapControls } from './MapControls';
import type { MapScene, RegionView } from './scene';
import styles from './layers.module.scss';

const requestedScope = readMapScope(new URLSearchParams(window.location.search));

function initialDestination(index: RegionIndex): Destination {
    if (requestedScope) {
        const { regionKey, subregionKey } = requestedScope;
        const subregion = subregionKey && index[subregionKey]
            ? subregionKey : REGION_DICT[regionKey].subregions.find((id) => index[id]);
        if (subregion) return { regionKey, subregion, level: index[subregion] };
    }
    return defaultDestination;
}

function App() {
    const [index, setIndex] = useState<RegionIndex>({});
    const [request, setRequest] = useState<Destination>();
    const [current, setCurrent] = useState<{ region: Region; destination: Destination; view?: RegionView }>();
    const [floor, setFloor] = useState<number | null>(null);
    const [error, setError] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [scene, setScene] = useState<MapScene>();
    const sceneRef = useRef<MapScene>(undefined);
    const [navigating, setNavigating] = useState(false);
    const setActiveScene = useCallback((next: MapScene | undefined) => {
        sceneRef.current = next;
        setScene(next);
    }, []);

    useEffect(() => {
        const abort = new AbortController();
        void loadRegionIndex(abort.signal).then((loaded) => {
            if (abort.signal.aborted) return;
            setIndex(loaded);
            setRequest((previous) => previous ?? initialDestination(loaded));
        }).catch((reason: Error) => {
            if (!abort.signal.aborted) setError(reason.message);
        });
        return () => abort.abort();
    }, [attempt]);

    useEffect(() => {
        if (!request) return;
        const abort = new AbortController();
        setError(undefined);
        setNavigating(false);
        const markers = loadSubregionMarkers(request.subregion);
        void preloadMapFonts(request.regionKey).catch((reason: unknown) => console.warn('Layer map fonts unavailable:', reason));
        void Promise.all([loadRegion(request, abort.signal), markers]).then(async ([region, points]) => {
            if (abort.signal.aborted) return;
            const activeScene = sceneRef.current;
            let view: RegionView | undefined;
            if (activeScene && activeScene.level !== region.level) {
                setNavigating(true);
                view = await activeScene.navigate(region, request, abort.signal);
                if (abort.signal.aborted) return;
            }
            useRegion.setState({ currentRegionKey: request.regionKey, currentSubregionKey: request.subregion });
            useMarkerStore.setState({
                points: points.filter(({ id }) => Boolean(region.points[id])).map(({ id }) => id),
                visibleSubregionKey: request.subregion,
                currentActivePoint: null,
                commentOpenRequest: null,
                imageOpenRequest: null,
            });
            setFloor(null);
            setNavigating(false);
            setCurrent({ region, destination: request, view });
        }).catch((reason: Error) => {
            if (!abort.signal.aborted) {
                setNavigating(false);
                setError(reason.message);
            }
        });
        return () => abort.abort();
    }, [request, attempt]);

    return <MapPage surface={{
        zoom: scene?.zoom,
        canvas: <div className={styles.surface}>
            <LayersCanvas key={current?.region.level} region={current?.region} arrival={current?.destination.arrival}
                view={current?.view} navigating={navigating} floor={floor} onFloor={setFloor} onTravel={setRequest}
                onSceneReady={setActiveScene} error={error} retry={() => setAttempt((n) => n + 1)} />
        </div>,
        controls: (sidebarOpen) => <MapControls sidebarOpen={sidebarOpen} index={index}
            currentRegionKey={current?.region.regionKey ?? request?.regionKey ?? defaultDestination.regionKey}
            subregion={current?.region.subregion ?? request?.subregion ?? defaultDestination.subregion}
            preparing={!error && request !== current?.destination ? request?.regionKey ?? null : null}
            floors={current?.region.floors ?? []} floor={floor} onFloor={setFloor} onTravel={setRequest} onResetView={() => {
                setFloor(null);
                scene?.resetView();
            }} />,
    }} />;
}

async function bootstrap() {
    const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (favicon) favicon.href = hakoniwaIcon;
    const scope = requestedScope && hasLayerPreview(requestedScope.regionKey)
        ? requestedScope : { regionKey: defaultDestination.regionKey, subregionKey: defaultDestination.subregion };
    useRegion.setState({ currentRegionKey: scope.regionKey, currentSubregionKey: scope.subregionKey });
    useMarkerStore.getState().setVisibleSubregionKey(scope.subregionKey);
    useMarkerStore.getState().setFilterKeys(['tp_point'], true);
    await i18nInitPromise;
    await Promise.allSettled([fontLoader(), preloadMapFonts(scope.regionKey)]);
    const root = document.getElementById('root');
    if (!root) throw new Error('Root element #root was not found');
    createRoot(root).render(<App />);
}
void bootstrap();
