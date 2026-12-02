import { withModuleRecovery } from '@/lib/dom/useRetryImport';

export const loadPlanar = withModuleRecovery(() => import('./planar'));
