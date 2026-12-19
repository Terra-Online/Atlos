import type { SessionUser } from '@/services/auth';
import type { EFBindingSummary } from '@/services/endfield/backendClient';
import { isOlderBindingVersion, readEFTrackerConf } from '@/services/endfield/config';
import { backendKey } from '@/services/http/backendEnvironment';

export const BACKEND_CACHE_KEY = backendKey('talos:backendCache');
export const CACHED_BINDING_UPDATED_EVENT = 'endfield:cached-binding-updated';
const CACHE_VER = 1;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type SessionSnap = {
    ts: number;
    value: SessionUser | null;
};

type BindingSnap = {
    ts: number;
    uid: string;
    value: EFBindingSummary | null;
};

type BackendCache = {
    ver: number;
    session?: SessionSnap;
    binding?: BindingSnap;
};

type CacheHit<T> = {
    hit: boolean;
    value: T;
};

let sessionMemory: SessionUser | null = null;
let sessionMemoryHit = false;

const isFresh = (ts: number): boolean => {
    const now = Date.now();
    return Number.isFinite(ts) && ts <= now && now - ts <= CACHE_TTL_MS;
};

const readRawCache = (): string | null => {
    try {
        return typeof window !== 'undefined' ? window.localStorage.getItem(BACKEND_CACHE_KEY) : null;
    } catch {
        return null;
    }
};

const readCache = (raw = readRawCache()): BackendCache => {
    try {
        if (!raw) return { ver: CACHE_VER };
        const parsed = JSON.parse(raw) as Partial<BackendCache>;
        if (parsed.ver !== CACHE_VER) {
            return { ver: CACHE_VER };
        }
        return {
            ver: CACHE_VER,
            session: parsed.session,
            binding: parsed.binding,
        };
    } catch {
        return { ver: CACHE_VER };
    }
};

const writeCache = (cache: BackendCache): void => {
    try {
        if (typeof window !== 'undefined') window.localStorage.setItem(BACKEND_CACHE_KEY, JSON.stringify(cache));
    } catch {
        // A disabled or full local store only prevents reuse on the next read.
    }
};

export const getCachedSession = (): CacheHit<SessionUser | null> => {
    return sessionMemoryHit ? { hit: true, value: sessionMemory } : { hit: false, value: null };
};

export const setCachedSession = (value: SessionUser | null): void => {
    sessionMemory = value;
    sessionMemoryHit = true;
};

export const getCachedBinding = (uid?: string | null): CacheHit<EFBindingSummary | null> => {
    const cache = readCache();
    if (!uid || !cache.binding || !isFresh(cache.binding.ts) || cache.binding.uid !== uid) {
        return { hit: false, value: null };
    }
    return { hit: true, value: cache.binding.value };
};

export const getBindingSummaryKey = (value: EFBindingSummary | null | undefined): string | null =>
    value ? JSON.stringify([value.bound, value.enabled, value.provider, value.serverId, value.roleId, value.bindingVersion]) : null;

export const getStoredBindingKey = (raw?: string | null): string | null => {
    const { binding } = readCache(raw);
    return binding ? JSON.stringify([binding.uid, getBindingSummaryKey(binding.value)]) : null;
};

export const setCachedBinding = (uid: string, value: EFBindingSummary | null): boolean => {
    const cache = readCache();
    const previous = cache.binding?.uid === uid && isFresh(cache.binding.ts) ? cache.binding : undefined;
    if (value?.bound) {
        const tracker = readEFTrackerConf();
        if (isOlderBindingVersion(value.bindingVersion, previous?.value?.bindingVersion) ||
            (tracker?.bindingUid === uid &&
                isOlderBindingVersion(value.bindingVersion, tracker.bindingVersion))) return false;
    }
    writeCache({
        ...cache,
        binding: {
            ts: Date.now(),
            uid,
            value,
        },
    });
    if (typeof window !== 'undefined' && (!previous || getBindingSummaryKey(previous.value) !== getBindingSummaryKey(value))) {
        window.dispatchEvent(new Event(CACHED_BINDING_UPDATED_EVENT));
    }
    return true;
};
