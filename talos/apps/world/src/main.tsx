import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { ViewerApp, PanelProvider, prepareViewerPackage, type GraphicsInfo, type OpenFallback } from '@endfield/noclip-viewer/host';
import '@/styles/global.scss';
import './style.scss';
import './preview.css';
import { i18nInitPromise } from '@/locale';
import { Preview } from './preview';
import { Failure } from './failure';
import { Panel } from './panel';
import type { Scenes } from './services/scene';

const search = new URL(location.href).searchParams;
const fallback: OpenFallback = async (canvas, signal, stopped) => {
    if (typeof WebGL2RenderingContext === 'undefined')
        throw new DOMException('WebGL2 is unavailable in this browser.', 'NotSupportedError');
    return (await import('./webgl/device')).open(canvas, signal, stopped);
};
const BenchmarkRoute =
    import.meta.env.DEV && search.has('benchmark')
        ? lazy(() => import('./route-inspection'))
        : null;

// Keep the controls out of the route inspection view.
const inspectRoute =
    BenchmarkRoute !== null ||
    (import.meta.env.DEV && search.get('planRoute') === 'nearest');

export async function mount(scenes: Scenes, initial?: ReturnType<Scenes['start']>) {
    // Normal selection owns retries, errors and any subsequent navigation.
    void initial?.ready.then((selection) => {
        if (selection?.source.rangeWindow) prepareViewerPackage(selection.source);
    }, () => {});
    const stop = () => scenes.stop();
    let graphics: GraphicsInfo | undefined;
    const root = createRoot(document.getElementById('root')!);
    root.render(
        <StrictMode>
            <PanelProvider component={inspectRoute ? () => null : Panel}>
                <ViewerApp
                    fallback={fallback}
                    autoRecover
                    graphics={(info) => { graphics = info; }}
                    failureView={(reason, retry, attempts) => (
                        <Failure
                            reason={reason}
                            retry={retry?.mode === 'webgl2' && typeof WebGL2RenderingContext === 'undefined' ? undefined : retry}
                            graphics={graphics}
                            attempts={attempts}
                            stop={stop}
                        />
                    )}
                    showSidePanels={inspectRoute}
                    filtersUrl={
                        import.meta.env.VITE_WORLD_FILTERS_URL as
                            | string
                            | undefined
                    }
                    overlay={(viewer, panelRoot, attempts) => (
                        <>
                            <Preview
                                viewer={viewer}
                                graphics={graphics}
                                scenes={scenes}
                                panelRoot={panelRoot}
                                attempts={attempts}
                                showCamera={!inspectRoute}
                            />
                            {BenchmarkRoute && (
                                <Suspense fallback={null}>
                                    <BenchmarkRoute
                                        viewer={viewer}
                                        panelRoot={panelRoot}
                                    />
                                </Suspense>
                            )}
                        </>
                    )}
                />
            </PanelProvider>
        </StrictMode>,
    );
    // The region menu subscribes to the locale store. Loading its labels and
    // fonts can overlap device allocation and pipeline compilation.
    try {
        await i18nInitPromise;
    } catch (error) {
        root.unmount();
        throw error;
    }
}
