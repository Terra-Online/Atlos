import { useEffect, useMemo, useRef, useState } from 'react';
import { MapCore } from '@/services/map/core/map';
import { useMarkerStore } from '@/store/marker';
import { useDisplayedPointProgress } from '@/store/guideProgress';
import { useUiPrefsStore, useHideCompletedMarkers } from '@/store/uiPrefs';
import { useLocatorStore } from '@/store/locator';
import { readEFTrackerConf, subscribeEFTrackerConf, type EFTrackerScope } from '@/services/endfield';
import { getLocatorReminderTypeKeys } from '@/pages/locator/proximityReminder';
import { isRecordToolEnabled } from '@/devtools/loadDevTool';
import { hasId } from '@/services/map/selection/activateMarker';
import { hasLassoPreview } from '@/services/map/selection/useMapMultiSelect';

const AUTO_CLUSTER_THRESHOLD = 300;
const AUTO_CLUSTER_FILTER_COUNT = 6;

/**
 * Hook for managing marker layer logic
 * Handles marker filtering and collected points updates
 */
export function useMarker(
    mapCore: MapCore | null,
    currentRegion: string,
    mapInitialized: boolean,
) {
    const filter = useMarkerStore((state) => state.filter);
    const collectedPoints = useDisplayedPointProgress();
    const selectedPoints = useMarkerStore((state) => state.selectedPoints);
    const temporarySelectedPoints = useMarkerStore((state) => state.temporarySelectedPoints);
    const markerDataVersion = useMarkerStore((state) => state.markerDataVersion);
    const visibleSubregionKey = useMarkerStore((state) => state.visibleSubregionKey);
    const prefsHideCompletedMarkers = useHideCompletedMarkers();
    const locatorViewMode = useLocatorStore((state) => state.viewMode);
    const locatorPosition = useLocatorStore((state) => state.lastPosition);
    const [locatorConfigVersion, setLocatorConfigVersion] = useState(0);
    const initialFilterApplied = useRef(false);
    const prevSelectedRef = useRef<{ core: MapCore; selected: string[]; temporary: string[] } | null>(null);

    useEffect(() => subscribeEFTrackerConf(() => setLocatorConfigVersion((version) => version + 1)), []);

    const locatorReminderTypeKeys = useMemo(() => {
        void locatorConfigVersion;
        const config = readEFTrackerConf();
        if (config?.trackPoints === false) return [];
        const scopes: EFTrackerScope[] = config?.scope && config.scope.length ? config.scope : ['balanced'];
        return getLocatorReminderTypeKeys(scopes);
    }, [locatorConfigVersion]);

    // 第一次初始化时应用已保存的 filter
    useEffect(() => {
        if (mapCore && mapInitialized && !initialFilterApplied.current) {
            mapCore.markerLayer.initializeWithFilter(filter);
            initialFilterApplied.current = true;
        }
    }, [mapCore, mapInitialized, filter]);

    // 区域切换时重置 filter 应用标记
    useEffect(() => {
        initialFilterApplied.current = false;
    }, [currentRegion]);

    // Progress changes membership only when completed points are hidden.
    // updateCollectedPoints still publishes stacking, checkmarks and counts.
    const hiddenPoints = prefsHideCompletedMarkers ? collectedPoints : null;
    useEffect(() => {
        const markerLayer = mapCore?.markerLayer;
        markerLayer?.setVisibleSubregion(currentRegion, visibleSubregionKey);
        markerLayer?.filterMarker(filter);
    }, [filter, currentRegion, mapCore, hiddenPoints, visibleSubregionKey]);

    // A data-ready notification publishes membership; changeRegion has already
    // reconciled visibility. Reapplying filters here repeats a whole-region pass.
    useEffect(() => {
        const points = mapCore?.markerLayer.getCurrentPoints(currentRegion)
            .map((point) => point.id) ?? [];
        useMarkerStore.setState({ points });
    }, [currentRegion, mapCore, markerDataVersion]);

    // Keep production auto-clustering unless the recording tool explicitly opts out.
    useEffect(() => {
        if (isRecordToolEnabled()) return;
        const prefsAutoCluster = useUiPrefsStore.getState().prefsAutoClusterEnabled;
        if (!prefsAutoCluster) return;

        const markerLayer = mapCore?.markerLayer;
        if (!markerLayer) return;

        const visibleMarkerCount = markerLayer.getVisibleMarkerCount();
        const triggerCluster = useUiPrefsStore.getState().triggerCluster;
        const shouldAutoCluster =
            visibleMarkerCount > AUTO_CLUSTER_THRESHOLD || filter.length > AUTO_CLUSTER_FILTER_COUNT;

        if (shouldAutoCluster && !triggerCluster) {
            useUiPrefsStore.getState().setTriggerCluster(true);
        }
    }, [mapCore, filter]);

    useEffect(() => {
        const markerLayer = mapCore?.markerLayer;
        if (markerLayer) {
            markerLayer.updateCollectedPoints(collectedPoints);
        }
    }, [collectedPoints, mapCore]);

    // Update marker selected style based on selectedPoints changes
    useEffect(() => {
        if (!mapCore) return;
        const previous = prevSelectedRef.current;
        const before = previous?.core === mapCore ? previous : { selected: [], temporary: [] };
        const current = { core: mapCore, selected: selectedPoints, temporary: temporarySelectedPoints };
        prevSelectedRef.current = current;
        if (before.temporary === current.temporary && (before.selected === current.selected
            || hasLassoPreview(mapCore.map, before.selected, current.selected, current.temporary))) return;

        // A temporary selection and a permanent selection can own the same
        // highlight. Only visit the sources whose immutable snapshots changed.
        const changes: { id: string; selected: boolean }[] = [];
        const diff = (a: typeof before, b: typeof before, selected: boolean) => {
            if (a.selected !== b.selected) for (const id of a.selected) {
                if (!hasId(b.selected, id) && !hasId(b.temporary, id)) changes.push({ id, selected });
            }
            if (a.temporary !== b.temporary) for (const id of a.temporary) {
                if (!hasId(a.selected, id) && !hasId(b.selected, id) && !hasId(b.temporary, id)) changes.push({ id, selected });
            }
        };
        diff(current, before, true);
        diff(before, current, false);
        if (changes.length) mapCore.markerLayer.updateSelectedMarkers(changes);
    }, [selectedPoints, temporarySelectedPoints, mapCore, markerDataVersion]);

    useEffect(() => {
        const markerLayer = mapCore?.markerLayer;
        if (!markerLayer) return;

        if (locatorViewMode === 'off' || !locatorPosition) {
            markerLayer.clearProximityReminder();
            return;
        }

        markerLayer.updateProximityReminder({
            currentRegion,
            subregionKey: locatorPosition.subregionKey,
            locatorProfile: locatorPosition.locatorProfile,
            position: {
                x: locatorPosition.gameX,
                y: locatorPosition.gameY,
                z: locatorPosition.gameZ,
            },
            typeKeys: locatorReminderTypeKeys,
        });
    }, [mapCore, currentRegion, locatorPosition, locatorReminderTypeKeys, locatorViewMode, collectedPoints, markerDataVersion]);
}
