import { StrictMode, lazy, Suspense, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ViewerApp, PanelProvider } from '@endfield-noclip/viewer/host';
import '@endfield-noclip/viewer/style.css';
import '@/styles/global.scss';
import './style.scss';
import './preview.css';
import { i18nInitPromise } from '@/locale';
import { Preview } from './preview';
import { readLaunch, type Launch } from './route';
import { Panel } from './panel';

const BenchmarkRoute =
    import.meta.env.DEV && new URL(location.href).searchParams.has('benchmark')
        ? lazy(() => import('./route-inspection'))
        : null;

const HiddenPanel = () => null;

function World({ launch }: { launch: Launch }) {
    const [settings, showSettings] = useState(false);
    return (
        <PanelProvider component={settings ? Panel : HiddenPanel}>
            <ViewerApp
                filtersUrl={
                    import.meta.env.VITE_WORLD_FILTERS_URL as string | undefined
                }
                overlay={(viewer, panelRoot) => (
                    <>
                        <Preview
                            viewer={viewer}
                            launch={launch}
                            panelRoot={panelRoot}
                            onSettings={showSettings}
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
    );
}

const root = createRoot(document.getElementById('root')!);
void i18nInitPromise.then(() => {
    try {
        const launch = readLaunch(
            new URL(location.href),
            import.meta.env.VITE_WORLD_CATALOG_URL as string | undefined,
        );
        root.render(
            <StrictMode>
                <World launch={launch} />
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
