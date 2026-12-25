/** Check APIs before downloading a scene or evaluating the renderer. */
export function startupProblem() {
    if (globalThis.isSecureContext === false) return 'insecure';
    if (typeof navigator.gpu?.requestAdapter !== 'function') return 'api';
    if (
        typeof Worker !== 'function' || typeof WebAssembly !== 'object' ||
        typeof ReadableStream !== 'function' || !ReadableStream.prototype.getReader ||
        typeof AbortSignal !== 'function' || !AbortSignal.prototype.throwIfAborted
    ) return 'runtime';
}

export function needsCompatibility() {
    return !Map.prototype.getOrInsertComputed || !WeakMap.prototype.getOrInsertComputed ||
        !Promise.withResolvers || !Map.groupBy || !Set.prototype.isSubsetOf ||
        !Array.prototype.toSorted || !Array.prototype.toSpliced ||
        !DataView.prototype.getFloat16 || !DataView.prototype.setFloat16 ||
        !ReadableStream.prototype[Symbol.asyncIterator] ||
        typeof Iterator === 'undefined' || !Iterator.prototype.map ||
        !Iterator.prototype.some || !Iterator.prototype.toArray;
}
