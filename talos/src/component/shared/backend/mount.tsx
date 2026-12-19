import { createRoot } from 'react-dom/client';
import { initTheme } from '@/platform/theme';
import { isProductionReadOnly } from '@/services/http/backendEnvironment';
import { BackendSwitch, type Surface } from './BackendSwitch';

export function mountBackendSwitch(surface: Surface = 'map'): void {
    if (surface === 'hub' && isProductionReadOnly) initTheme();
    // Keep the return path independent of map renderer changes and the hub auth gate.
    const host = document.createElement('div');
    document.body.append(host);
    createRoot(host).render(<BackendSwitch surface={surface} />);
}
