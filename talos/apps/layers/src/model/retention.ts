/** Retaining a second copy of a large scene is optional on memory-constrained devices. */
export function canRetainGraphics(): boolean {
    if (typeof document !== 'undefined' && document.hidden) return false;
    const memory = typeof navigator !== 'undefined' && 'deviceMemory' in navigator ? navigator.deviceMemory : undefined;
    return typeof memory !== 'number' || memory > 4;
}

/** Bound a single idle graphics handoff. The next owner cancels expiry on acquisition. */
export function expireGraphics(dispose: () => void) {
    const expire = () => {
        cancel();
        dispose();
    };
    const onVisibility = () => { if (document.hidden) expire(); };
    const timer = setTimeout(expire, 15_000);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', expire);
    function cancel() {
        clearTimeout(timer);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pagehide', expire);
    }
    return cancel;
}
