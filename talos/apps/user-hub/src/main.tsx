import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { i18nInitPromise as mainI18nInitPromise } from '@main/locale';
import { i18nInitPromise } from '@hub/locale';
import ReleaseBanner from '@main/component/banner/releaseBanner';
import { isProductionReadOnly } from '@main/services/http/backendEnvironment';
import '@hub/styles/global.scss';

const root = document.getElementById('root');
if (!root) throw new Error('User hub root is missing.');
const view = import.meta.env.PROD ? createRoot(root) : undefined;
const banner = view && <ReleaseBanner entry={import.meta.env.BASE_URL} />;
view?.render(<StrictMode>{banner}</StrictMode>);
if (import.meta.env.VITE_ORG_BETA === '1') void import('@main/component/shared/backend/mount').then(({ mountBackendSwitch }) => mountBackendSwitch('hub'));

const layoutFontsReady = Promise.all([
    document.fonts.load("500 1rem 'HMSans_EN'"),
    document.fonts.load("700 1rem 'HMSans_EN'"),
    document.fonts.load("500 1rem 'Novecento Medium'"),
    document.fonts.load("700 1rem 'Novecento DemiBold'"),
]).catch(() => undefined);

void Promise.all([i18nInitPromise, mainI18nInitPromise, layoutFontsReady]).then(
    () => {
        (view ?? createRoot(root)).render(
            <StrictMode>
                {banner}
                {!isProductionReadOnly && <App />}
            </StrictMode>,
        );
    },
);
