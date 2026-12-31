import { startupProblem } from './runtime';
import { readLaunch } from './route';
import { restoringView } from './view-storage';
import { pointOpening, type Openings, type PackedIndex } from '@endfield/noclip-format/edition';

interface Hints extends Openings {
    catalog: string;
    release: string;
    groups: PackedIndex['groups'];
    files: Record<string, string>;
    navigation?: string;
    scenes: Record<string, string[]>;
    areas: Record<string, string>;
}

declare const __WORLD_HINTS__: Hints;

// This runs inside the HTML response, before the renderer and the JS entry.
// Only preload URLs already selected by the build. The scene loader still
// owns validation, cancellation, fallback and the actual camera selection.
function preload(hints: Hints) {
    if (startupProblem() || new URL(hints.catalog).origin === location.origin) return;
    const launch = readLaunch(new URL(location.href), hints.catalog);
    const point = launch.point && pointOpening(hints.groups, launch.point);
    if (launch.point && !point) return;
    const area = point ? point.partition : launch.subregion;
    const scene = point ? point.scene : hints.areas[area];
    if (!Object.hasOwn(hints.scenes, scene)) return;
    const opening = !restoringView(hints.release) && (point ? point.file : hints.openings?.[scene]);
    const table = opening && new URL(opening, document.baseURI).href;
    for (const file of [hints.files[area], ...hints.scenes[scene], table, hints.navigation]) {
        if (!file) continue;
        const link = document.createElement('link');
        link.rel = 'preload';
        link.as = 'fetch';
        link.crossOrigin = 'anonymous';
        link.href = new URL(file, hints.catalog).href;
        // This tiny page unlocks the first range requests in parallel with boot.
        if (file === table) link.fetchPriority = 'high';
        document.head.append(link);
    }
}

try {
    preload(__WORLD_HINTS__);
} catch {
    // Invalid links and platforms without preload use normal entry handling.
}
