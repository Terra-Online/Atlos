import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import MapPage from '@/pages/MapPage';
import { i18nInitPromise, preloadMapFonts } from '@/locale';
import { fontLoader } from '@/locale/fontLoader';
import { loadSubregionMarkers } from '@/data/marker';
import useRegion from '@/store/region';
import { useMarkerStore } from '@/store/marker';
import '@/styles/global.scss';
import { defaultDestination, loadRegion, loadRegionIndex, type Destination, type Region, type RegionIndex } from './region';
import { LayersCanvas } from './LayersCanvas';
import { MapControls } from './MapControls';
import type { MapScene } from './scene';

function App() {
    const [index, setIndex] = useState<RegionIndex>({});
    const [request, setRequest] = useState(defaultDestination);
    const [current, setCurrent] = useState<{ region: Region; destination: Destination }>();
    const [floor, setFloor] = useState<number | null>(null);
    const [error, setError] = useState<string>();
    const [attempt, setAttempt] = useState(0);
    const [scene, setScene] = useState<MapScene>();

    useEffect(() => {
        const abort = new AbortController();
        void loadRegionIndex(abort.signal).then(setIndex).catch((reason: Error) => {
            if (!abort.signal.aborted) setError(reason.message);
        });
        return () => abort.abort();
    }, [attempt]);

    useEffect(() => {
        const abort = new AbortController();
        setError(undefined);
        const markers = loadSubregionMarkers(request.subregion);
        void preloadMapFonts(request.regionKey).catch((reason: unknown) => console.warn('Layer map fonts unavailable:', reason));
        void Promise.all([loadRegion(request, abort.signal), markers]).then(([region, points]) => {
            if (abort.signal.aborted) return;
            useRegion.setState({ currentRegionKey: request.regionKey, currentSubregionKey: request.subregion });
            useMarkerStore.setState({
                points: points.filter(({ id }) => Boolean(region.points[id])).map(({ id }) => id),
                visibleSubregionKey: request.subregion,
                currentActivePoint: null,
                commentOpenRequest: null,
                imageOpenRequest: null,
            });
            setFloor(null);
            setCurrent({ region, destination: request });
        }).catch((reason: Error) => {
            if (!abort.signal.aborted) setError(reason.message);
        });
        return () => abort.abort();
    }, [request, attempt]);

    return <MapPage surface={{
        zoom: scene?.zoom,
        canvas: <LayersCanvas key={current?.region.level} region={current?.region} arrival={current?.destination.arrival}
            floor={floor} onFloor={setFloor} onTravel={setRequest} onSceneReady={setScene}
            error={error} retry={() => setAttempt((n) => n + 1)} />,
        controls: (sidebarOpen) => <MapControls sidebarOpen={sidebarOpen} index={index}
            currentRegionKey={current?.region.regionKey ?? request.regionKey}
            subregion={current?.region.subregion ?? request.subregion} preparing={!error && request !== current?.destination ? request.regionKey : null}
            floors={current?.region.floors ?? []} floor={floor} onFloor={setFloor} onTravel={setRequest} onResetView={() => {
                setFloor(null);
                scene?.resetView();
            }} />,
    }} />;
}

async function bootstrap() {
    useRegion.setState({ currentRegionKey: defaultDestination.regionKey, currentSubregionKey: defaultDestination.subregion });
    useMarkerStore.getState().setVisibleSubregionKey(defaultDestination.subregion);
    await i18nInitPromise;
    await Promise.allSettled([fontLoader(), preloadMapFonts(defaultDestination.regionKey)]);
    const root = document.getElementById('root');
    if (!root) throw new Error('Root element #root was not found');
    createRoot(root).render(<App />);
}
void bootstrap();
