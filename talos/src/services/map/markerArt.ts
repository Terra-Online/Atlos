import { isFrameless, markerImageKey } from '@/services/assets/markerKeys.js';
import type { IMarkerType } from '@/data/marker';
import { getItemIconUrl, getMarkerSubIconUrl } from '@/services/assets/resource';
import type { MarkerArt } from './core/canvas/canvasMarkerPaint';

export const createMarkerArt = (type: IMarkerType): MarkerArt => ({
    image: getItemIconUrl(markerImageKey(type)),
    subImage: type.subIcon ? getMarkerSubIconUrl(type.subIcon) : '',
    noFrame: isFrameless(type),
    tier: '',
});
