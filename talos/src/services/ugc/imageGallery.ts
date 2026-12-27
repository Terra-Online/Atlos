import { parseTimestamp } from '@/lib/format/time';
import type { UGCImage } from './client';

export const MARKER_IMAGE_LIMIT = 10;
export const MAX_GALLERY_IMAGES = 24;
const SERIES_GAP_MS = 15 * 60 * 1000;

export const isPending = (image: Pick<UGCImage, 'status'>): boolean =>
    image.status === 'pending_openai' || image.status === 'pending_audit';

export function selectGalleryImages(images: Iterable<UGCImage>, requestedId?: string): UGCImage[] {
    const rows = Array.from(images, image => ({
        image,
        pending: isPending(image),
        time: parseTimestamp(image.createdAt)?.getTime(),
    })).sort((a, b) => Number(b.pending) - Number(a.pending) || (b.time ?? 0) - (a.time ?? 0));

    // Keep the newest series first, but let the viewer step through it from the beginning.
    // Unknown authors, missing dates and the boundary between pending and public break a series.
    const groups: (typeof rows)[] = [];
    for (const row of rows) {
        const group = groups[groups.length - 1];
        const last = group?.[group.length - 1];
        const uid = row.image.author?.publicUid;
        if (
            last && uid && uid === last.image.author?.publicUid
            && row.pending === last.pending && row.time !== undefined && last.time !== undefined
            && last.time - row.time <= SERIES_GAP_MS
        ) {
            group.push(row);
        } else {
            groups.push([row]);
        }
    }

    const visible: UGCImage[] = [];
    let publicCount = 0;
    for (const group of groups) {
        if (!group[0].pending) {
            if (publicCount >= MARKER_IMAGE_LIMIT && !group.some(row => row.image.id === requestedId)) continue;
            publicCount += group.length;
        }
        group.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
        visible.push(...group.map(row => row.image));
    }

    // A direct link may target an image beyond both the public page and the owner's additions.
    const page = visible.slice(0, MAX_GALLERY_IMAGES);
    const linked = requestedId && visible.find(image => image.id === requestedId);
    if (linked && !page.includes(linked)) page[page.length - 1] = linked;
    return page;
}
