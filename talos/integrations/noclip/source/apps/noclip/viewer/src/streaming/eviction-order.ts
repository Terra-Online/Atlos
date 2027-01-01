import { BlobKind } from '@endfield/noclip-format/blobs';

import type { ContentItem } from './stream-manager.ts';

type Candidate = Pick<ContentItem, 'blob' | 'kind' | 'usedFrame' | 'coarseTexture' | 'priority'> & {
	resident: { bytes: number } | null;
};

// Preserve geometry to prevent pop-in, and keep the coarse tail that anchors
// a texture's finer levels. Fine textures have no extra grace.
const age = (item: Candidate): number =>
	item.usedFrame + (item.kind !== BlobKind.Texture ? 600 : item.coarseTexture ? 120 : 0);

const totals = new Float64Array(256);

/**
 * Sort only the oldest part that can cover the requested bytes. Age is the
 * primary key, so retaining the whole boundary bin also retains all ties.
 * A frame deadline can still stop the caller anywhere along that prefix.
 */
export const orderForEviction = (items: Candidate[], needed: number, created: Int32Array): void => {
	if (items.length > totals.length) {
		let first = Infinity;
		let last = -Infinity;
		for (const item of items) {
			const frame = age(item);
			first = Math.min(first, frame);
			last = Math.max(last, frame);
		}
		const width = Math.ceil((last - first + 1) / totals.length);
		totals.fill(0);
		for (const item of items) {
			totals[Math.floor((age(item) - first) / width)] += item.resident?.bytes ?? 0;
		}
		let bin = 0;
		while (bin < totals.length && needed > 0) needed -= totals[bin++];
		const cutoff = first + bin * width;
		if (cutoff <= last) {
			let end = 0;
			for (const item of items) {
				if (age(item) < cutoff) items[end++] = item;
			}
			items.length = end;
		}
	}
	items.sort(
		(a, b) =>
			age(a) - age(b) ||
			(b.resident?.bytes ?? 0) - (a.resident?.bytes ?? 0) ||
			a.priority - b.priority ||
			created[a.blob] - created[b.blob],
	);
};
