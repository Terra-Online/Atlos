import { bootstrapMap } from './bootstrapMap';

const enforceLocalhostHost = (): boolean => {
    if (typeof window === 'undefined') return false;
    if (window.location.hostname !== '127.0.0.1') return false;

    const url = new URL(window.location.href);
    url.hostname = 'localhost';
    window.location.replace(url.toString());
    return true;
};

if (!enforceLocalhostHost()) {
    if (import.meta.env.VITE_ORG_BETA === '1') void import('./component/shared/backend/mount').then(({ mountBackendSwitch }) => mountBackendSwitch());
    void bootstrapMap();
}
