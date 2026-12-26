import { getAuthBase } from '@/services/http/authRuntime';

// Opt in after Bayes and the WAF serve both prefixes. Never retry individual
// failures on a second prefix because a 404 can mean a removed contribution.
export const ugcQueryBase = getAuthBase() + (import.meta.env.VITE_UGC_READS === '1' ? '/ugc/v1' : '/uploads/v1');
