import { useCallback, useEffect, useRef } from 'react';
import { useAuthStore } from '@/store/auth';

/** A UI request belongs to this mount and its authentication owner. */
export function useRequestOwner(scope: 'session' | 'owner' = 'session') {
    const versionKey = scope === 'owner' ? 'sessionOwnerVersion' : 'sessionVersion';
    const version = useAuthStore((state) => state[versionKey]);
    const uid = useAuthStore((state) => state.sessionUser?.uid);
    const lifetime = useRef<object | null>(null);
    useEffect(() => {
        lifetime.current = {};
        return () => { lifetime.current = null; };
    }, []);
    return useCallback(() => {
        const owner = lifetime.current;
        return () => {
            const state = useAuthStore.getState();
            return owner !== null && lifetime.current === owner && state.sessionUser?.uid === uid && state[versionKey] === version;
        };
    }, [uid, version, versionKey]);
}
