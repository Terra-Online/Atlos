/** best-effort storage of immutable package blobs, before decompression */
export interface BlobCache {
	/** Presence hints for speculative reads only. A hit still needs a normal validated read on demand. */
	openingKeys?(): Promise<ReadonlySet<string> | undefined>;
	/**
	 * @param keys credential-free piece identities, including package, archive, size and range
	 * @returns independently transferable buffers in request order, with `undefined` for misses
	 */
	read(keys: readonly string[]): Promise<(ArrayBuffer | undefined)[]>;
	/**
	 * @param entries stored bytes under the same keys as {@link read}; buffers may be transferred immediately
	 *   after this call, without waiting for the transaction to commit
	 */
	write(entries: readonly { key: string; bytes: Uint8Array<ArrayBuffer> }[]): void;
}

const BUDGET = 512 * 1024 * 1024;
// piece keys are strings. the numeric key holds the total and has no entry in the eviction index.
const TOTAL = 0;

interface PieceInfo {
	key: string;
	size: number;
	written: number;
}

// keep accounting and eviction in the writer's transaction so tabs share one budget. page through
// just the oldest metadata, never the payloads; hits don't need to update recency.
const trim = (pieces: IDBObjectStore, info: IDBObjectStore, total: number): void => {
	if (total <= BUDGET) {
		info.put(total, TOTAL);
		return;
	}
	const oldest: IDBRequest<PieceInfo[]> = info.index('written').getAll(undefined, 64);
	oldest.onsuccess = () => {
		if (oldest.result.length === 0) {
			info.transaction.abort();
			return;
		}
		let remaining = total;
		for (const { key, size } of oldest.result) {
			pieces.delete(key);
			info.delete(key);
			remaining -= size;
			if (remaining <= BUDGET) {
				break;
			}
		}
		trim(pieces, info, remaining);
	};
};

const blobCache = (db: IDBDatabase): BlobCache => {
	let closed = false;
	let writable = true;
	// Missing keys should not queue behind hundreds of writes on a cold flight.
	// The index is a hint only. Positive hits still read and validate the bytes,
	// and an oversized store falls back to ordinary IDB reads.
	const limit = 16_384;
	// Another tab can populate the same cache. After the opening burst
	// let it supply subsequent misses through ordinary IDB transactions.
	const hintsUntil = performance.now() + 15_000;
	let hints: Set<string> | undefined = new Set();
	let indexed = false;
	const indexing = Promise.withResolvers<void>();
	try {
		const keys = db.transaction('pieces', 'readonly').objectStore('pieces').getAllKeys(undefined, limit + 1);
		keys.onerror = () => {
			hints = undefined;
			indexing.resolve();
		};
		keys.onsuccess = () => {
			indexing.resolve();
			if (!hints || keys.result.length > limit) {
				hints = undefined;
				return;
			}
			for (const key of keys.result) if (typeof key === 'string') hints.add(key);
			if (hints.size > limit) hints = undefined;
			else indexed = true;
		};
	} catch {
		hints = undefined;
		indexing.resolve();
	}
	// A traversal emits many independent archive ranges in the same turn.
	// Reuse one transaction until the next microtask or any intervening write.
	let reading: IDBTransaction | undefined;
	db.onversionchange = () => {
		closed = true;
		db.close();
	};
	db.addEventListener('close', () => {
		closed = true;
		indexing.resolve();
	});
	return {
		async openingKeys() {
			await indexing.promise;
			return !closed && indexed && performance.now() < hintsUntil ? hints : undefined;
		},
		read(keys) {
			const { promise, resolve } = Promise.withResolvers<(ArrayBuffer | undefined)[]>();
			const miss = () => resolve(keys.map(() => undefined));
			if (hints && performance.now() >= hintsUntil) hints = undefined;
			const known = hints;
			if (closed || keys.length === 0 || (indexed && known && !keys.some((key) => known.has(key)))) {
				miss();
				return promise;
			}
			try {
				const tx = reading ?? db.transaction('pieces', 'readonly');
				if (!reading) {
					reading = tx;
					queueMicrotask(() => {
						if (reading === tx) {
							reading = undefined;
						}
					});
				}
				const pieces = tx.objectStore('pieces');
				const reads = keys.map((key) => indexed && known && !known.has(key) ? undefined : pieces.get(key));
				tx.addEventListener('abort', miss);
				tx.addEventListener('complete', () => {
					resolve(reads.map((entry) => entry?.result instanceof ArrayBuffer ? entry.result : undefined));
				});
			} catch {
				miss();
			}
			return promise;
		},
		write(entries) {
			if (closed || !writable || entries.length === 0) {
				return;
			}
			reading = undefined;
			let tx: IDBTransaction | undefined;
			try {
				tx = db.transaction(['pieces', 'info'], 'readwrite', { durability: 'relaxed' });
				// quota can be smaller than our budget. stop submitting writes but keep serving hits.
				tx.addEventListener('abort', () => {
					writable = false;
				});
				const pieces = tx.objectStore('pieces');
				const info = tx.objectStore('info');
				const written = Date.now();
				let delta = 0;
				for (const { key, bytes } of entries) {
					// charge for small records too, not just the payload
					const size = bytes.byteLength + 2 * key.length + 256;
					if (bytes.byteLength === 0 || delta + size > BUDGET) {
						continue;
					}
					// put snapshots synchronously. only a subrange needs a copy to exclude adjacent bytes.
					if (hints && hints.add(key).size > limit) hints = undefined;
					const { buffer, byteOffset, byteLength } = bytes;
					pieces.put(
						byteLength === buffer.byteLength ? buffer : buffer.slice(byteOffset, byteOffset + byteLength),
						key,
					);
					const previous: IDBRequest<PieceInfo | undefined> = info.get(key);
					previous.onsuccess = () => {
						delta -= previous.result?.size ?? 0;
					};
					info.put({ key, size, written }, key);
					delta += size;
				}
				// requests run in order, so all replacement sizes are known by this callback.
				const total: IDBRequest<number | undefined> = info.get(TOTAL);
				total.onsuccess = () => trim(pieces, info, (total.result ?? 0) + delta);
			} catch {
				tx?.abort();
				writable = false;
			}
		},
	};
};

// Direct reads and the stream manager share a connection across scene switches.
let connection: Promise<BlobCache | null> | undefined;

/** @returns the origin's shared blob cache, or `null` if IndexedDB is unavailable or blocked */
export const openBlobCache = (): Promise<BlobCache | null> => {
	if (connection) {
		return connection;
	}
	const { promise, resolve } = Promise.withResolvers<BlobCache | null>();
	let request: IDBOpenDBRequest;
	try {
		// preserve existing texture entries; all streamed blobs use the same key and schema.
		request = indexedDB.open('endfield-noclip-textures', 1);
	} catch {
		resolve(null);
		return promise;
	}
	connection = promise;
	const forget = () => {
		if (connection === promise) {
			connection = undefined;
		}
	};
	let blocked = false;
	request.onblocked = () => {
		blocked = true;
		forget();
		resolve(null);
	};
	request.addEventListener('error', () => {
		forget();
		resolve(null);
	});
	request.onupgradeneeded = () => {
		request.result.createObjectStore('pieces');
		request.result.createObjectStore('info').createIndex('written', 'written');
	};
	request.onsuccess = () => {
		if (blocked) {
			request.result.close();
			return;
		}
		request.result.addEventListener('close', forget);
		request.result.addEventListener('versionchange', forget);
		resolve(blobCache(request.result));
	};
	return promise;
};
