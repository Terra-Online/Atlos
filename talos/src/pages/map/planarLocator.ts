import L from 'leaflet';
import useRegion from '@/store/region';
import { REGION_DICT } from '@/data/map';
import { ensureMapPane } from '@/services/map/panes';
import { createTrackerMarker, setTrackerBearing, stopTrackerPulse } from '@/services/map/locatorMarker';
import { isRegionSwitching } from '@/services/map/regionLifecycle';
import { LOCATOR_RETURN_CURRENT_EVENT, useLocatorStore, type LocatorPosition, type LocatorViewMode } from '@/store/locator';

const calculateTrackerBearing = (map: L.Map, from: L.LatLng, to: L.LatLng): number | null => {
    const fromPoint = map.latLngToLayerPoint(from);
    const toPoint = map.latLngToLayerPoint(to);
    const dx = toPoint.x - fromPoint.x;
    const dy = toPoint.y - fromPoint.y;
    if ((dx * dx + dy * dy) < 0.25) return null;

    return Math.atan2(dy, dx) * (180 / Math.PI) + 90;
};

const lerp = (from: number, to: number, alpha: number): number => from + (to - from) * alpha;

type AnimationState = {
    rafId: number | null;
    running: boolean;
    from: L.LatLng | null;
    to: L.LatLng | null;
    startTime: number;
    keepCentered: boolean;
};

const getPositionSceneKey = ({ mapId, levelId }: Pick<LocatorPosition, 'mapId' | 'levelId'>): string =>
    `${mapId}\n${levelId}`;

const LOCATOR_TARGET_ZOOM = 3;
const LOCATOR_FOLLOW_CENTER_RATIO = 0.25;
const LOCATOR_MOVE_ANIMATION_MS = 900;
const LOCATOR_POSITION_EPSILON = 0.0001;

const hasLocatorPositionChanged = (from: L.LatLng, to: L.LatLng): boolean => (
    Math.abs(from.lat - to.lat) > LOCATOR_POSITION_EPSILON
    || Math.abs(from.lng - to.lng) > LOCATOR_POSITION_EPSILON
);

export function bindPlanarLocator(map: L.Map, config: { centerOnPosition?: boolean; locatorSync: boolean },
    synced: { region: string | null; subregion: string | null }, isRunning: () => boolean) {
    const pane = ensureMapPane(map, 'locator');
    const layer = L.layerGroup().addTo(map);
    let marker: L.Marker | null = null;
    let currentRegion: string | null = null;
    let pendingFocus: L.LatLng | null = null;
    let lastScene: string | null = null;
    let programmatic = false;
    let programmaticTimeout: number | null = null;
    let centered = false;
    const animation: AnimationState = { rafId: null, running: false, from: null, to: null, startTime: 0, keepCentered: false };

    const isLocatorRegionVisible = (regionKey = currentRegion): boolean => {
        if (!regionKey) return true;
        return useRegion.getState().currentRegionKey === regionKey;
    };

    const syncTrackerLayerVisibility = (regionKey = currentRegion) => {
        if (isLocatorRegionVisible(regionKey)) {
            if (!map.hasLayer(layer)) {
                layer.addTo(map);
            }
            return;
        }
        if (map.hasLayer(layer)) {
            layer.remove();
        }
    };

    const releaseProgrammaticViewChange = () => {
        programmatic = false;
        map.off('moveend', releaseProgrammaticViewChange);
        if (programmaticTimeout !== null) {
            window.clearTimeout(programmaticTimeout);
            programmaticTimeout = null;
        }
    };

    const focusLocatorPosition = (target: L.LatLng) => {
        releaseProgrammaticViewChange();
        programmatic = true;
        const targetZoom = Math.min(LOCATOR_TARGET_ZOOM, map.getMaxZoom());
        map.once('moveend', releaseProgrammaticViewChange);
        programmaticTimeout = window.setTimeout(releaseProgrammaticViewChange, 1500);
        map.flyTo(target, targetZoom, {
            animate: true,
            duration: 0.9,
        });
    };

    const panLocatorIntoCenterBand = (target: L.LatLng) => {
        if (useLocatorStore.getState().viewMode !== 'tracking') return;
        if (!isLocatorRegionVisible()) return;

        const size = map.getSize();
        if (!size.x || !size.y) return;

        const point = map.latLngToContainerPoint(target);
        const center = size.divideBy(2);
        const dx = point.x - center.x;
        const dy = point.y - center.y;
        const limitX = size.x * LOCATOR_FOLLOW_CENTER_RATIO;
        const limitY = size.y * LOCATOR_FOLLOW_CENTER_RATIO;

        if (Math.abs(dx) <= limitX && Math.abs(dy) <= limitY) return;

        releaseProgrammaticViewChange();
        programmatic = true;
        map.once('moveend', releaseProgrammaticViewChange);
        programmaticTimeout = window.setTimeout(releaseProgrammaticViewChange, 1200);
        map.panTo(target, {
            animate: true,
            duration: 0.65,
        });
    };

    const keepLocatorAtCenter = (target: L.LatLng) => {
        if (useLocatorStore.getState().viewMode !== 'tracking') return;
        if (!isLocatorRegionVisible()) return;

        releaseProgrammaticViewChange();
        programmatic = true;
        map.once('moveend', releaseProgrammaticViewChange);
        programmaticTimeout = window.setTimeout(releaseProgrammaticViewChange, 1200);
        map.panTo(target, {
            animate: true,
            duration: 0.45,
        });
    };

    const consumePendingLocatorFocus = () => {
        const target = pendingFocus;
        if (!target) return;
        pendingFocus = null;
        if (useLocatorStore.getState().viewMode === 'tracking') focusLocatorPosition(target);
    };

    const consumePlanarFocus = (appliedSubregion?: string) => {
        const store = useLocatorStore.getState();
        const target = store.pendingPlanarFocus;
        if (!target || isRegionSwitching(map)) return;
        const { currentRegionKey, currentSubregionKey, subregionSwitchRequest } = useRegion.getState();
        if (currentRegionKey !== target.regionKey ||
            (target.subregionKey && (currentSubregionKey !== target.subregionKey ||
                (subregionSwitchRequest && appliedSubregion !== target.subregionKey)))) return;

        store.setPendingPlanarFocus(null);
        const latLng = L.latLng(target.lat, target.lng);
        currentRegion = target.regionKey;
        syncTrackerLayerVisibility();

        if (!marker) marker = createTrackerMarker(pane, latLng).addTo(layer);
        if (store.lastPosition?.regionKey === target.regionKey) {
            lastScene = getPositionSceneKey(store.lastPosition);
        }
        centered = true;
        focusLocatorPosition(latLng);
    };

    const onRegionSwitched = () => {
        syncTrackerLayerVisibility();
        synced.region = null;
        if (isLocatorRegionVisible() && !useRegion.getState().subregionSwitchRequest) {
            consumePendingLocatorFocus();
        }
        consumePlanarFocus();
    };

    const markDetachedByUserViewChange = (event: L.LeafletEvent) => {
        if (config.centerOnPosition || programmatic || !isRunning()) return;
        const store = useLocatorStore.getState();
        // Leaflet also emits zoomstart during a region or subregion change requested by the locator.
        if (event.type === 'zoomstart' && (pendingFocus || store.pendingPlanarFocus) &&
            (isRegionSwitching(map) || useRegion.getState().subregionSwitchRequest)) return;
        if (store.viewMode === 'tracking') store.setViewMode('detached');
    };

    const returnToCurrentPosition = () => {
        const lastPosition = useLocatorStore.getState().lastPosition;
        if (!lastPosition) return;
        const target = L.latLng(lastPosition.lat, lastPosition.lng);
        const regionKey = lastPosition.regionKey;
        const subregionKey = lastPosition.subregionKey;
        currentRegion = regionKey ?? null;
        pendingFocus = target;

        if (subregionKey) {
            useRegion.getState().requestSubregionSwitch(subregionKey);
            return;
        }

        if (regionKey && REGION_DICT[regionKey] && regionKey !== useRegion.getState().currentRegionKey) {
            useRegion.getState().setCurrentRegion(regionKey);
            return;
        }

        pendingFocus = null;
        syncTrackerLayerVisibility(regionKey ?? null);
        focusLocatorPosition(target);
    };

    const onSubregionSwitched = (event: L.LeafletEvent & { subregionId?: string }) => {
        consumePendingLocatorFocus();
        consumePlanarFocus(event.subregionId);
    };

    const setTargetPosition = (target: L.LatLng, options?: { keepCentered?: boolean }) => {
        if (!marker) return;

        const keepCentered = Boolean(options?.keepCentered);
        const current = marker.getLatLng();
        const positionChanged = hasLocatorPositionChanged(current, target);
        if (!positionChanged) {
            marker.setLatLng(target);
            return;
        }

        const bearing = calculateTrackerBearing(map, current, target);
        if (bearing !== null) {
            setTrackerBearing(marker, bearing);
            stopTrackerPulse(marker);
        }

        animation.from = current;
        animation.to = target;
        animation.startTime = performance.now();
        animation.keepCentered = keepCentered;

        if (keepCentered) {
            releaseProgrammaticViewChange();
            programmatic = true;
            programmaticTimeout = window.setTimeout(
                releaseProgrammaticViewChange,
                LOCATOR_MOVE_ANIMATION_MS + 300,
            );
            if (isLocatorRegionVisible()) {
                map.once('moveend', releaseProgrammaticViewChange);
                map.panTo(target, {
                    animate: true,
                    duration: LOCATOR_MOVE_ANIMATION_MS / 1000,
                });
            }
        }

        if (animation.running) return;

        animation.running = true;
        const animate = (now: number) => {
            if (!marker || !animation.from || !animation.to) {
                animation.running = false;
                animation.rafId = null;
                return;
            }

            const durationMs = LOCATOR_MOVE_ANIMATION_MS;
            const t = Math.min(1, (now - animation.startTime) / durationMs);
            const eased = 1 - (1 - t) ** 3;
            const next = L.latLng(
                lerp(animation.from.lat, animation.to.lat, eased),
                lerp(animation.from.lng, animation.to.lng, eased),
            );
            marker.setLatLng(next);

            if (t >= 1) {
                if (animation.keepCentered && !isLocatorRegionVisible()) {
                    releaseProgrammaticViewChange();
                }
                animation.running = false;
                animation.rafId = null;
                return;
            }

            animation.rafId = requestAnimationFrame(animate);
        };

        animation.rafId = requestAnimationFrame(animate);
    };

    const update = (position: LocatorPosition, mode: LocatorViewMode) => {
        const target = L.latLng(position.lat, position.lng);
        currentRegion = position.regionKey ?? null;
        syncTrackerLayerVisibility(position.regionKey ?? null);

        let shouldDeferFocus = false;
        const sceneKey = getPositionSceneKey(position);
        const isFirstScene = lastScene === null;
        const sceneChanged = isFirstScene || sceneKey !== lastScene;

        if (!marker) {
            marker = createTrackerMarker(pane, target).addTo(layer);
        }

        const mappedRegion = position.regionKey ?? null;
        const tracking = mode === 'tracking';
        const syncScene = config.locatorSync && tracking && sceneChanged;
        const shouldFocusScene = Boolean(syncScene
            && mappedRegion
            && REGION_DICT[mappedRegion]);

        if (syncScene && mappedRegion && REGION_DICT[mappedRegion]) {
            const store = useRegion.getState();
            const targetRegion = mappedRegion;
            if (
                targetRegion !== store.currentRegionKey
                && targetRegion !== synced.region
            ) {
                pendingFocus = target;
                marker.setLatLng(target);
                store.setCurrentRegion(targetRegion);
                synced.region = targetRegion;
                shouldDeferFocus = true;
            }
        }

        if (
            syncScene
            && position.subregionKey
            && position.subregionKey !== synced.subregion
        ) {
            pendingFocus = target;
            useRegion.getState().requestSubregionSwitch(position.subregionKey);
            synced.subregion = position.subregionKey;
            shouldDeferFocus = true;
        }

        lastScene = sceneKey;

        if (shouldDeferFocus) {
            marker.setLatLng(target);
            centered = true;
            return;
        }

        if (shouldFocusScene) {
            centered = true;
            marker.setLatLng(target);
            focusLocatorPosition(target);
            return;
        }

        if (!centered) {
            centered = true;
            marker.setLatLng(target);
            if (config.centerOnPosition) {
                keepLocatorAtCenter(target);
            }
            return;
        }

        if (config.centerOnPosition && tracking) {
            setTargetPosition(target, { keepCentered: true });
            return;
        }

        setTargetPosition(target);
        panLocatorIntoCenterBand(target);
    };

    const clearPosition = () => {
        if (animation.rafId !== null) cancelAnimationFrame(animation.rafId);
        animation.rafId = null;
        animation.running = false;
        releaseProgrammaticViewChange();
        if (marker) layer.removeLayer(marker);
        marker = null;
        currentRegion = null;
        pendingFocus = null;
        lastScene = null;
        centered = false;
    };
    const unsubscribePosition = useLocatorStore.subscribe((state, previous) => {
        if (!state.lastPosition && previous.lastPosition) clearPosition();
    });

    map.on('talos:regionSwitched', onRegionSwitched);
    map.on('talos:subregionSwitched', onSubregionSwitched);
    map.on('dragstart', markDetachedByUserViewChange);
    map.on('zoomstart', markDetachedByUserViewChange);
    window.addEventListener(LOCATOR_RETURN_CURRENT_EVENT, returnToCurrentPosition);
    consumePlanarFocus();

    const dispose = () => {
        unsubscribePosition();
        map.off('talos:regionSwitched', onRegionSwitched);
        map.off('talos:subregionSwitched', onSubregionSwitched);
        map.off('dragstart', markDetachedByUserViewChange);
        map.off('zoomstart', markDetachedByUserViewChange);
        window.removeEventListener(LOCATOR_RETURN_CURRENT_EVENT, returnToCurrentPosition);
        clearPosition();
        layer.remove();
    };
    return { update, dispose };
}
