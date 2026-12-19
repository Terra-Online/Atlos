import { StrictMode, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { ViewerApp, PanelProvider } from '@endfield/noclip-viewer/host';
import '@endfield/noclip-viewer/style.css';
import '@/styles/global.scss';
import './style.scss';
import './preview.css';
import { i18nInitPromise } from '@/locale';
import { Preview } from './preview';
import { Panel } from './panel';
import { CameraBar } from './camera-bar';
import type { Scenes } from './services/scene';

const search = new URL(location.href).searchParams;
const BenchmarkRoute =
    import.meta.env.DEV && search.has('benchmark')
        ? lazy(() => import('./route-inspection'))
        : null;

// Keep the controls out of the route inspection view.
const inspectRoute =
    BenchmarkRoute !== null ||
    (import.meta.env.DEV && search.get('planRoute') === 'nearest');

export async function mount(scenes: Scenes) {
    const root = createRoot(document.getElementById('root')!);
    root.render(
        <StrictMode>
            <PanelProvider component={inspectRoute ? () => null : Panel}>
                <ViewerApp
                    showSidePanels={inspectRoute}
                    filtersUrl={
                        import.meta.env.VITE_WORLD_FILTERS_URL as
                            | string
                            | undefined
                    }
                    overlay={(viewer, panelRoot) => (
                        <>
                            <Preview
                                viewer={viewer}
                                scenes={scenes}
                                panelRoot={panelRoot}
                            />
                            {!inspectRoute && <CameraBar viewer={viewer} />}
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
    // fonts can overlap WebGPU device allocation and pipeline compilation.
    try {
        await i18nInitPromise;
    } catch (error) {
        root.unmount();
        throw error;
    }
}
