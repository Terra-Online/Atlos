import { ViewportMarker } from '@/services/map/core/canvas/markerViewport';
import L from 'leaflet';
import { type SceneIcon, getMarkerState, setMarkerState } from '@/services/map/core/canvas/markerModel';
import { IMarkerData, type IMarkerType, MARKER_TYPE_DICT } from '@/data/marker';

import { createMarkerIcon } from './markerIcon';
import LOGGER from '@/lib/logging/logger';
import {
    MARKER_PREVIEW_ENTER_EVENT,
    MARKER_PREVIEW_LEAVE_EVENT,
} from '@/services/map/events/PreviewEvents';

import { useMarkerStore } from '@/store/marker';
import { getDisplayedPointProgress } from '@/store/guideProgress';
import { activateMarker, hasId } from '@/services/map/selection/activateMarker';
export { activateMarker } from '@/services/map/selection/activateMarker';
import { getLayerByTier, getLayerTier, useLayerStore, type LayerType } from '@/store/layer';
import { getAvailableLayers } from '@/services/map/tileCoverage';
import useRegion from '@/store/region';

interface MarkerStateHandlers {
    beforeCheck?: Parameters<typeof activateMarker>[1];
    onContextMenu?: (markerData: IMarkerData, originalEvent: MouseEvent) => void;
}

export const MARKER_ICON_DICT = Object.values(MARKER_TYPE_DICT).reduce<Record<string, SceneIcon>>(
    (icons, type: IMarkerType) => {
        icons[type.key] = createMarkerIcon(type);
        return icons;
    }, {},
);

const getMarkerTierLabel = (tier: number): string | null => {
    const normalizedTier = Math.trunc(tier);
    if (normalizedTier === 0) return null;
    return `${normalizedTier < 0 ? 'B' : 'L'}${Math.abs(normalizedTier)}`;
};

export const getMarkerRelativeTier = (markerData: IMarkerData, currentLayer: LayerType): number =>
    markerData.tier - getLayerTier(currentLayer);

export const syncMarkerTierAttribute = (
    layer: L.Layer,
    markerData: IMarkerData,
    currentLayer: LayerType = useLayerStore.getState().currentLayer,
): void => {
    if (!(layer instanceof L.Marker)) return;
    setMarkerState(layer, {
        tier: getMarkerTierLabel(markerData.tier) ?? '',
        offLayer: markerData.tier !== getLayerTier(currentLayer),
    });
};

const switchToMarkerLayer = (markerData: IMarkerData): void => {
    const targetLayer = getLayerByTier(markerData.tier);
    if (!targetLayer) return;

    const currentRegion = useRegion.getState().currentRegionKey;
    if (!getAvailableLayers(currentRegion).includes(targetLayer)) return;

    const layerStore = useLayerStore.getState();
    if (layerStore.currentLayer === targetLayer) return;
    layerStore.setCurrentLayer(targetLayer);
};

export const syncMarkerCollectedStacking = (layer: L.Marker, collected: boolean): void => {
    setMarkerState(layer, { completed: collected });
};

const syncMarkerState = (layer: L.Marker, markerId: string): void => {
    const markerStore = useMarkerStore.getState();
    const selected = hasId(markerStore.selectedPoints, markerId)
        || hasId(markerStore.temporarySelectedPoints, markerId);
    const checked = hasId(getDisplayedPointProgress(), markerId);
    setMarkerState(layer, { selected, checked, completed: checked });
};

const emitPreviewEnter = (markerData: IMarkerData): void => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(MARKER_PREVIEW_ENTER_EVENT, {
        detail: { marker: markerData },
    }));
};

export const emitPreviewLeave = (markerId: string): void => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(MARKER_PREVIEW_LEAVE_EVENT, {
        detail: { markerId },
    }));
};

const attachPreviewLifecycle = (layer: L.Marker, markerData: IMarkerData): void => {
    layer.on('mouseover', () => {
        emitPreviewEnter(markerData);
    });

    layer.on('mouseout', () => {
        emitPreviewLeave(markerData.id);
    });
    layer.on('viewporthide', () => {
        emitPreviewLeave(markerData.id);
        if (getMarkerState(layer).appearing) setMarkerState(layer, { appearing: false });
    });
};

export function getMarkerLayer(
    markerData: IMarkerData,
    onClick?: (markerData: IMarkerData) => void,
    collectedPoints?: string[],
    handlers?: MarkerStateHandlers,
): ViewportMarker {
    const icon = MARKER_ICON_DICT[markerData.type];
    if (!icon) LOGGER.warn('marker type not found', markerData.type);
    const layer = new ViewportMarker(markerData.pos, {
        icon,
        alt: markerData.type,
    });

    if (collectedPoints && hasId(collectedPoints, markerData.id)) {
        setMarkerState(layer, { checked: true, completed: true });
    }
    layer.on('add', () => {
        syncMarkerTierAttribute(layer, markerData);
        syncMarkerState(layer, markerData.id);
        setMarkerState(layer, { appearing: true });
    });
    layer.on('click', (event: L.LeafletMouseEvent) => {
        event.originalEvent.stopPropagation();
        switchToMarkerLayer(markerData);
        const disappearing = activateMarker(markerData, handlers?.beforeCheck);
        if (disappearing !== undefined) setMarkerState(layer, { disappearing });
        syncMarkerState(layer, markerData.id);
        LOGGER.debug('marker clicked', markerData);
        onClick?.(markerData);
    });
    layer.on('contextmenu', (event: L.LeafletMouseEvent) => {
        if (event.originalEvent.altKey) return;
        L.DomEvent.stop(event.originalEvent);
        handlers?.onContextMenu?.(markerData, event.originalEvent);
    });
    attachPreviewLifecycle(layer, markerData);
    return layer;
}
