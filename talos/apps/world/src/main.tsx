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
import { readLaunch } from './route';

const search = new URL(location.href).searchParams;
const BenchmarkRoute =
    import.meta.env.DEV && search.has('benchmark')
        ? lazy(() => import('./route-inspection'))
        : null;

// Keep the controls out of the route inspection view.
const inspectRoute =
    BenchmarkRoute !== null ||
    (import.meta.env.DEV && search.get('planRoute') === 'nearest');

const root = createRoot(document.getElementById('root')!);
void i18nInitPromise.then(() => {
    try {
        const launch = readLaunch(
            new URL(location.href),
            import.meta.env.VITE_WORLD_CATALOG_URL as string | undefined,
        );
        root.render(
            <StrictMode>
                <PanelProvider component={inspectRoute ? () => null : Panel}>
                    <ViewerApp
                        filtersUrl={
                            import.meta.env.VITE_WORLD_FILTERS_URL as
                                | string
                                | undefined
                        }
                        overlay={(viewer, panelRoot) => (
                            <>
                                <Preview
                                    viewer={viewer}
                                    launch={launch}
                                    panelRoot={panelRoot}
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
    } catch (error) {
        root.render(
            <main role='alert'>
                {error instanceof Error ? error.message : String(error)}
            </main>,
        );
    }
});
