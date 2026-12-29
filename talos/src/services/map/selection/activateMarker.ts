import type { IMarkerData } from '@/data/marker';
import { useMarkerStore } from '@/store/marker';
import { getActivePoints } from '@/store/userRecord';
import { commitPointProgress } from '@/store/history';
import { useUiPrefsStore } from '@/store/uiPrefs';

// Manual selections and lasso selections share a store, but only the latter are batch collected.
export const lassoSelection = new Set<string>();
export const isLassoSelected = (id: string) => lassoSelection.has(id);

// Store arrays are immutable snapshots. Cache membership once per snapshot,
// avoiding an O(markers × selected/collected) scan when layers are attached.
const membership = new WeakMap<readonly string[], ReadonlySet<string>>();
export const hasId = (ids: readonly string[], id: string): boolean => {
    if (ids.length < 32) return ids.includes(id);
    let index = membership.get(ids);
    if (!index) { index = new Set(ids); membership.set(ids, index); }
    return index.has(id);
};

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
    const lassoIds = selectedIds.filter((id) => lassoSelection.has(id));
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
    lassoIds.forEach((id) => lassoSelection.delete(id));

    return true;
}
