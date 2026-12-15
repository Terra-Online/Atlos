import type { IMarkerType } from '@/data/marker';
import { getItemIconUrl, getMarkerSubIconUrl } from '@/services/assets/resource';
import { createMarkerArt } from '@/services/map/markerArt';
import { SceneIcon } from '@/services/map/core/canvas/markerModel';
import type { MarkerArt } from '@/services/map/core/canvas/canvasMarkerPaint';

export const clusterRadius = 60;
export const clusterMaxZoom = 2;
const diamondCrates = new Set(['crate_i', 'crate_ii', 'crate_iii', 'cratesurprise', 'cratelocked']);

export const createClusterArt = (type: IMarkerType, count: number): MarkerArt => ({
    image: getItemIconUrl(type.key),
    subImage: !type.noFrame && type.subIcon ? getMarkerSubIconUrl(type.subIcon) : '',
    noFrame: Boolean(type.noFrame),
    tier: '',
    count: String(count),
    progressShape: diamondCrates.has(type.key) ? 'diamond' : type.noFrame ? 'badge' : undefined,
});

/** Shared artwork and anchors for the main map and passive preview minimap. */
export const createMarkerIcon = (type: IMarkerType): SceneIcon =>
    new SceneIcon(createMarkerArt(type), type.key);
