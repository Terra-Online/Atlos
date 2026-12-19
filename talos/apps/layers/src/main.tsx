import { bootstrapMap } from '@/bootstrapMap';

if (import.meta.env.VITE_ORG_BETA === '1') void import('@/component/shared/backend/mount').then(({ mountBackendSwitch }) => mountBackendSwitch());
void bootstrapMap('layers');
