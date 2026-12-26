import type { IMarkerData } from '@/data/marker';
import { useMarkerStore } from '@/store/marker';
import { getActivePoints } from '@/store/userRecord';
import { commitPointProgress } from '@/store/history';
import { useUiPrefsStore } from '@/store/uiPrefs';

// Store arrays are immutable snapshots. Cache membership once per snapshot,
// avoiding an O(markers × selected/collected) scan when layers are attached.
const membership = new WeakMap<readonly string[], ReadonlySet<string>>();
export const hasId = (ids: readonly string[], id: string): boolean => {
    if (ids.length < 32) return ids.includes(id);
    let index = membership.get(ids);
    if (!index) { index = new Set(ids); membership.set(ids, index); }
    return index.has(id);
};

// The lasso emits unique IDs in dictionary order. Keep the immutable snapshot
// itself for batch collection; build its membership index only on demand.
let lassoSelection: readonly string[] = [];
let published: readonly string[] | undefined;
export const isLassoSelected = (id: string) => hasId(lassoSelection, id);

// Removing a selection elsewhere (context menu, undo, etc.) must also end
// lasso ownership. A later manual click should never collect a whole batch.
export const watchLassoSelection = () => useMarkerStore.subscribe(({ selectedPoints }, previous) => {
    if (!lassoSelection.length || selectedPoints === previous.selectedPoints || selectedPoints === published) return;
    lassoSelection = selectedPoints.length ? lassoSelection.filter(id => hasId(selectedPoints, id)) : [];
});

function publish(selectedPoints: string[]) {
    published = selectedPoints;
    try { useMarkerStore.setState({ selectedPoints }); }
    finally { published = undefined; }
    return selectedPoints;
}

/** Additions are disjoint from the current selection. Removals may include
 * points that are checked or untouched. Manual selections retain their order. */
export function commitLasso(ids: string[], deselect: boolean): string[] | undefined {
    if (!ids.length) return;
    const current = useMarkerStore.getState().selectedPoints;
    if (!deselect) {
        lassoSelection = current.length ? lassoSelection.concat(ids) : ids;
        return publish(current.length ? current.concat(ids) : ids);
    }
    if (!current.length) return;
    const all = current.length === ids.length && current.every((id, i) => id === ids[i]);
    const remaining = all ? [] : current.filter(id => !hasId(ids, id));
    if (remaining.length === current.length) return;
    lassoSelection = remaining.length ? lassoSelection.filter(id => !hasId(ids, id)) : [];
    return publish(remaining);
}

const ensureMarkerTypeFilterSelected = (typeKey: string): void => {
    const markerStore = useMarkerStore.getState();
    if (markerStore.filter.includes(typeKey)) return;
    markerStore.setFilter([...markerStore.filter, typeKey]);
};

const checkSingleMarker = (id: string): void => {
    commitPointProgress(`Collect ${id}`, { collect: [id] });
    useMarkerStore.getState().setSelected(id, false);
    useMarkerStore.getState().setTemporarySelected(id, false);
};

/** Advance the point's selection and collection state for either map surface. */
export function activateMarker(markerData: IMarkerData, beforeCheck?: (marker: IMarkerData, context: { filterWasActive: boolean }) => boolean): boolean | undefined {
    const filterWasActive = useMarkerStore.getState().filter.includes(markerData.type);
    ensureMarkerTypeFilterSelected(markerData.type);

    const markerStore = useMarkerStore.getState();
    const selectedNow = hasId(markerStore.selectedPoints, markerData.id)
        || hasId(markerStore.temporarySelectedPoints, markerData.id);
    const checkedNow = hasId(getActivePoints(), markerData.id);

    if (!selectedNow && !checkedNow) {
        useMarkerStore.getState().setSelected(markerData.id, true);
    } else if (selectedNow && !checkedNow) {
        const keepVisibleAfterCheck = beforeCheck?.(markerData, { filterWasActive }) ?? false;
        const allSelected = useMarkerStore.getState().selectedPoints;
        if (isLassoSelected(markerData.id) && allSelected.length > 1 && batchCheckSelectedPoints(allSelected)) {
            // batch check handled
        } else {
            checkSingleMarker(markerData.id);
        }

        const shouldHideCompleted = useUiPrefsStore.getState().prefsHideCompletedMarkers;
        return shouldHideCompleted && !keepVisibleAfterCheck;
    } else {
        const id = markerData.id;
        commitPointProgress(`Uncollect ${id}`, { uncollect: [id] });
        useMarkerStore.getState().setSelected(id, false);
        useMarkerStore.getState().setTemporarySelected(id, false);
    }
    return undefined;
}

/**
 * Batch-check handler: when any of the lasso-selected markers is clicked,
 * mark ALL of them as checked (activePoints) in one undoable step.
 *
 * This should be called from the marker click handler when the clicked
 * marker is in the current lasso selection.
 */
export function batchCheckSelectedPoints(selectedIds: string[]) {
    // Only batch-check markers that were selected via lasso, not manual clicks
    const lassoIds = selectedIds === lassoSelection ? selectedIds : selectedIds.filter(isLassoSelected);
    if (lassoIds.length === 0) return false;

    const markerStore = useMarkerStore.getState();
    const activePoints = new Set(getActivePoints());

    // Find ids that are lasso-selected but not yet checked
    const unchecked = lassoIds.filter(
        (id) => !activePoints.has(id),
    );

    if (unchecked.length === 0) return false;

    if (!commitPointProgress(`Collect ${unchecked.length} markers`, { collect: unchecked })) {
        return false;
    }

    markerStore.setSelectedBatch(unchecked, false);

    // Clear lasso tracking — they are now checked, batch-select lifecycle ends
    lassoSelection = lassoIds === lassoSelection ? [] : lassoSelection.filter(id => !hasId(lassoIds, id));

    return true;
}
