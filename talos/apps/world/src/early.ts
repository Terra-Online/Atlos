import { startupProblem } from './runtime';
import { readLaunch } from './route';
import { restoringView } from './view-storage';
import { openingFile, type Openings, type PackedIndex } from './services/edition';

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
    let area = launch.subregion;
    let scene = hints.areas[area];
    if (launch.point) {
        const target = Number(launch.point);
        const group = hints.groups.find(([, , deltas]) => {
            let id = 0;
            for (const delta of deltas) {
                id += delta;
                if (id >= target) return id === target;
            }
            return false;
        });
        if (!group) return;
        [area, scene] = group;
    }
    if (!Object.hasOwn(hints.scenes, scene)) return;
    const opening = !restoringView(hints.release) && openingFile(hints, scene, launch.point);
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
