import { useAuthStore } from '@/store/auth';

// Keep this read path independent of the authentication client's initialization.
let anonymousVersion: number | undefined;
let validating = false;
let paused = 0;

export const isVerifiedAnonymousSession = (): boolean => {
    const { sessionUser, sessionVersion } = useAuthStore.getState();
    return paused === 0 && !validating && !sessionUser && anonymousVersion === sessionVersion;
};

export const setAnonymousVersion = (version?: number): void => { anonymousVersion = version; };
export const setSessionValidating = (value: boolean): void => { validating = value; };
export const isSessionRefreshPaused = (): boolean => paused > 0;

export const pauseSessionRefresh = (): (() => void) => {
    paused += 1;
    let resumed = false;
    return () => {
        if (!resumed) { paused -= 1; resumed = true; }
    };
};
