const selectionKey = 'atlos:beta:backend';
export const isOrgBeta = import.meta.env.VITE_ORG_BETA === '1';
export const canSwitchBackend = isOrgBeta && typeof window !== 'undefined'
    && window.location.origin === 'https://beta.opendfieldmap.org';

function selectedProduction(): boolean {
    if (!canSwitchBackend) return false;
    try {
        return window.sessionStorage.getItem(selectionKey) === 'prod';
    } catch {
        return false;
    }
}

// API clients and stores are initialized together. Never change either under a live page.
export const isProductionReadOnly = selectedProduction();
const prefix = isOrgBeta ? `atlos:beta:${isProductionReadOnly ? 'prod' : 'uat'}:` : '';
export const backendKey = (key: string): string => isOrgBeta ? prefix + key : key;
let stale = false;

export function switchBackend(): boolean {
    if (!canSwitchBackend || stale) return false;
    try {
        window.sessionStorage.setItem(selectionKey, isProductionReadOnly ? 'uat' : 'prod');
    } catch {
        return false;
    }
    stale = true;
    return true;
}

if (canSwitchBackend) {
    // Suspend old clients before a BFCache freeze. Check the selection before other resume handlers run.
    window.addEventListener('pagehide', (event) => {
        if (event.persisted) stale = true;
    }, { capture: true });
    window.addEventListener('pageshow', (event) => {
        if (!event.persisted) return;
        stale = selectedProduction() !== isProductionReadOnly;
        if (stale) window.location.reload();
    }, { capture: true });
}

export function requireActiveBackend(): void {
    if (stale) throw new Error('Backend changed. Reload this page.');
}

export function requireWritableBackend(): void {
    requireActiveBackend();
    if (isProductionReadOnly) throw new Error('Production compatibility mode is read-only.');
}
