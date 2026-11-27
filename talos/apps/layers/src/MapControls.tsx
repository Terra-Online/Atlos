import { RegionMenu } from '@/component/regionSwitch/regionSwitch';
import { LayerSwitch } from '@/pages/layerSwitch/layerSwitch';
import { REGION_DICT } from '@/data/map';
import { LAYER_ORDER } from '@/data/map/tiles';
import { getLayerByTier, getLayerTier } from '@/store/layer';
import type { Destination, Floor, RegionIndex } from './region';

export function MapControls({ sidebarOpen, index, currentRegionKey, subregion, preparing, floors, floor, onFloor, onTravel, onResetView }: {
    sidebarOpen: boolean;
    index: RegionIndex;
    currentRegionKey: string;
    subregion: string;
    preparing: string | null;
    floors: Floor[];
    floor: number | null;
    onFloor: (id: number | null) => void;
    onTravel: (target: Destination) => void;
    onResetView: () => void;
}) {
    const supportedTiers = new Set(floors.map(({ number }) => number));
    const layers = LAYER_ORDER.filter((layer) => layer === 'M' || supportedTiers.has(getLayerTier(layer)));
    return <>
        <RegionMenu currentRegionKey={currentRegionKey} currentSubregionKey={subregion} isSidebarOpen={sidebarOpen}
            availableSubregions={Object.keys(index)} preparing={preparing}
            onSelect={(regionKey, selected) => {
                const id = selected ?? (regionKey !== currentRegionKey
                    ? REGION_DICT[regionKey]?.subregions.find((key) => index[key]) : undefined);
                if (id && index[id]) onTravel({ regionKey, level: index[id], subregion: id });
            }} />
        <LayerSwitch isSidebarOpen={sidebarOpen} layerPreview selection={{
            layer: getLayerByTier(floor ?? 0) ?? 'M',
            layers,
            select: (layer) => onFloor(getLayerTier(layer) || null),
            onOpen: onResetView,
        }} />
    </>;
}
