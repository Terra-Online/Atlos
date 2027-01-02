import { resolve } from 'node:path';

export const sourceRoot = import.meta.dirname;

// Explicit legacy extractors are repository roots. The owned packer is a
// workspace package, and its entry points live directly under src.
export function extractorSource(root: string, entry: string): string {
	return resolve(root, resolve(root) === sourceRoot ? 'src' : 'packages/extractor/src', entry);
}
