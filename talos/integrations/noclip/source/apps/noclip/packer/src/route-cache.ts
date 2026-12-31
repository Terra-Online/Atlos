import { createPhysicalPreparation } from '@opendfieldmap/ganglia/solver/host';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { deserialize } from 'node:v8';

/** Collision caches may preserve their numeric buffers in Node's binary format. */
export const readRouteInput = async <T,>(path: string): Promise<T> =>
	path.endsWith('.bin')
		? deserialize(await readFile(path))
		: JSON.parse(await readFile(path, 'utf8'));

type Entry = { key: string; value: unknown };
type Files = { ground: string; collision: string; movement: string };

const fileIdentity = async (path: string) => {
	const absolute = resolve(path);
	const info = await stat(absolute, { bigint: true });
	return {
		path: absolute,
		bytes: Number(info.size),
		key: JSON.stringify(
			[absolute, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(
				String,
			),
		),
	};
};

/**
 * @param maxInputBytes maximum serialized bytes retained for one physical input region
 * @returns a single-region preparation cache; failed work and oversized regions are never retained
 * @throws for a negative or non-integer input byte limit
 */
export const createRouteCache = (maxInputBytes = 512 * 1024 * 1024) => {
	if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 0) {
		throw new Error('invalid route input cache limit');
	}
	let generation = '';
	let enabled = false;
	let inputBytes = 0;
	let expected = new Map<string, string>();
	const inputs = new Map<string, Entry>();
	const prepared = createPhysicalPreparation();
	const clear = () => {
		generation = '';
		enabled = false;
		inputs.clear();
		prepared.clear();
		expected.clear();
	};
	return {
		clear,
		preparation: {
			clear: prepared.clear,
			async solve(...args: Parameters<typeof prepared.solve>) {
				try {
					return await prepared.solve(...args);
				} finally {
					if (!enabled) prepared.clear();
				}
			},
		},
		async begin(files: Files) {
			const identities = await Promise.all(
				Object.values(files).map(fileIdentity),
			);
			const key = JSON.stringify(identities.map((entry) => entry.key));
			if (key !== generation) {
				// Release the preceding region before decoding its replacement.
				clear();
				generation = key;
			}
			inputBytes = identities.reduce((sum, entry) => sum + entry.bytes, 0);
			enabled = inputBytes <= maxInputBytes;
			if (!enabled) prepared.clear();
			expected = new Map(identities.map((entry) => [entry.path, entry.key]));
			return key;
		},
		async read<T>(
			slot: 'ground' | 'collision' | 'movement' | 'devices',
			path: string,
		): Promise<T> {
			const identity = await fileIdentity(path);
			if (slot !== 'devices' && expected.get(identity.path) !== identity.key) {
				clear();
				throw new Error('route input changed after preparation began');
			}
			if (slot === 'devices' && inputBytes + identity.bytes > maxInputBytes) {
				enabled = false;
				inputs.clear();
				prepared.clear();
			}
			const existing = inputs.get(slot);
			if (enabled && existing?.key === identity.key) {
				return existing.value as T;
			}
			const value = await readRouteInput<T>(identity.path);
			const after = await fileIdentity(identity.path);
			if (after.key !== identity.key) {
				clear();
				throw new Error('route input changed while reading');
			}
			if (enabled && identity.bytes <= maxInputBytes) {
				inputs.set(slot, { key: identity.key, value });
			}
			return value as T;
		},
	};
};

export type RouteCache = ReturnType<typeof createRouteCache>;
