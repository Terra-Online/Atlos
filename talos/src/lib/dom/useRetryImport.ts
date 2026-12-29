import { useEffect, useState } from 'react';
import { retryLoad } from '../async/retryLoad';

const isStylesheetFailure = (error: unknown): error is Error =>
    error instanceof Error && error.message.startsWith('Unable to preload CSS for ');

/** Vite remembers stylesheet preload URLs, so a failed stylesheet needs a fresh document. */
export function withModuleRecovery<T>(load: () => Promise<T>): () => Promise<T> {
    let stylesheetError: Error | undefined;
    let pending: Promise<T> | undefined;
    return async () => {
        if (stylesheetError) throw stylesheetError;
        if (navigator.onLine === false) throw new Error('Offline');
        // Vite marks CSS as seen before it has loaded. Concurrent consumers
        // must share the first import, including its stylesheet result.
        pending ??= load().catch((error: unknown) => {
            if (isStylesheetFailure(error)) stylesheetError = error;
            throw error;
        }).finally(() => { pending = undefined; });
        return pending;
    };
}

const backoff = [800, 1600, 3200];
const moduleDelay = (error: unknown, retries: number) => isStylesheetFailure(error) ? undefined : backoff[retries];

/** Bound attempts per activation or reconnect. The owner can offer a fresh page after failure. */
export function useModuleImport<T>(load: () => Promise<T>, active: boolean) {
    const [loaded, setLoaded] = useState<{ value: T } | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        if (!active || loaded) return undefined;
        let pending: AbortController | undefined;
        const start = () => {
            if (pending) return;
            const controller = new AbortController();
            pending = controller;
            setFailed(false);
            void retryLoad(load, { signal: controller.signal, delay: moduleDelay }).then((value) => {
                if (!controller.signal.aborted) setLoaded({ value });
            }).catch(() => {
                if (!controller.signal.aborted) setFailed(true);
            });
        };
        const pause = () => {
            pending?.abort();
            pending = undefined;
            setFailed(true);
        };
        window.addEventListener('online', start);
        window.addEventListener('offline', pause);
        if (navigator.onLine === false) pause();
        else start();
        return () => {
            pending?.abort();
            window.removeEventListener('online', start);
            window.removeEventListener('offline', pause);
        };
    }, [active, load, loaded]);

    return { value: loaded?.value ?? null, failed: active && !loaded && failed };
}

/** Load on intent, retry transport failures, and abandon work when its owner closes. */
export function useRetryImport<T>(load: () => Promise<T>, active: boolean, delay = 800): T | null {
    const [loaded, setLoaded] = useState<{ value: T } | null>(null);
    useEffect(() => {
        if (!active || loaded) return undefined;
        const controller = new AbortController();
        void retryLoad(load, { signal: controller.signal, delay }).then((value) => {
            if (!controller.signal.aborted) setLoaded({ value });
        }).catch(() => {
            // Cancellation belongs to this owner; transport failures retry inside retryLoad.
        });
        return () => controller.abort();
    }, [active, delay, load, loaded]);
    return loaded ? loaded.value : null;
}
