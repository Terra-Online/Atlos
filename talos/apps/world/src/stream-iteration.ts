// Some hosts expose WebGPU and stream readers before async stream iteration.
// Install only in World. A released lock must never strand a cancelled read.
async function* chunks<T>(this: ReadableStream<T>, { preventCancel = false } = {}) {
    const reader = this.getReader();
    let cancel = false;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            cancel = !preventCancel;
            yield value;
            cancel = false;
        }
    } finally {
        const pending = cancel ? reader.cancel() : undefined;
        reader.releaseLock();
        await pending;
    }
}

export function ensureStreamIteration() {
    if (ReadableStream.prototype[Symbol.asyncIterator]) return;
    Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
        configurable: true,
        writable: true,
        value(this: ReadableStream, options?: { preventCancel?: boolean }) {
            return this.values?.(options) ?? chunks.call(this, options);
        },
    });
}
