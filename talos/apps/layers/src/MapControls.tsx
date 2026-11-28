import { RegionMenu } from '@/component/regionSwitch/regionSwitch';
import { LayerSwitch } from '@/pages/layerSwitch/layerSwitch';
import { LAYER_ORDER } from '@/data/map/tiles';
import { getLayerByTier, getLayerTier } from '@/store/layer';
import type { Floor } from './region';
import type { MapScope, MapView } from '@/services/routing/mapView';

export function MapControls({ sidebarOpen, currentRegionKey, subregion, preparing, floors, floor, onFloor, onSelectRegion, onSelectView, onResetView }: {
    sidebarOpen: boolean;
    currentRegionKey: string;
    subregion: string | null;
    preparing: string | null;
    floors: Floor[];
    floor: number | null;
    onFloor: (id: number | null) => void;
    onSelectRegion: (regionKey: string, subregion?: string) => void;
    onSelectView: (view: MapView, scope: MapScope) => void;
    onResetView: () => void;
}) {
    const supportedTiers = new Set(floors.map(({ number }) => number));
    const layers = LAYER_ORDER.filter((layer) => layer === 'M' || supportedTiers.has(getLayerTier(layer)));
    return <>
        <RegionMenu currentRegionKey={currentRegionKey} currentSubregionKey={subregion} isSidebarOpen={sidebarOpen}
            preparing={preparing}
            onSelect={(regionKey, selected) => {
                if (regionKey !== currentRegionKey || selected) onSelectRegion(regionKey, selected);
            }} />
        <LayerSwitch isSidebarOpen={sidebarOpen} layerPreview viewScope={{ regionKey: currentRegionKey, subregionKey: subregion }}
            onSelectView={onSelectView} selection={{
            layer: getLayerByTier(floor ?? 0) ?? 'M',
            layers,
            select: (layer) => onFloor(getLayerTier(layer) || null),
            onOpen: onResetView,
        }} />
    </>;
}
