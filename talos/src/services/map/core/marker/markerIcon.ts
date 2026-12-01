import { isFrameless, markerImageKey } from '@/services/assets/markerKeys.js';
import type { IMarkerType } from '@/data/marker';
import { getItemIconUrl, getMarkerSubIconUrl } from '@/services/assets/resource';
import { SceneIcon } from '@/services/map/core/canvas/markerModel';
import type { MarkerArt } from '@/services/map/core/canvas/canvasMarkerPaint';

export const clusterRadius = 60;
export const clusterMaxZoom = 2;

export const createClusterArt = (type: IMarkerType, count: number): MarkerArt => ({
    image: getItemIconUrl(type.key),
    subImage: !type.noFrame && type.subIcon ? getMarkerSubIconUrl(type.subIcon) : '',
    noFrame: Boolean(type.noFrame),
    tier: '',
    count: String(count),
});

/** Shared artwork and anchors for the main map and passive preview minimap. */
export const createMarkerIcon = (type: IMarkerType): SceneIcon =>
    new SceneIcon({
        image: getItemIconUrl(markerImageKey(type)),
        subImage: type.subIcon ? getMarkerSubIconUrl(type.subIcon) : '',
        noFrame: isFrameless(type),
        tier: '',
    }, type.key);
