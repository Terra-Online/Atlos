import L from 'leaflet';
import { TILE_SIZE } from '@/data/map/tiles';
import {
    getTileResourceUrl,
    type TileSource,
} from '@/services/assets/resource';
import {
    getMaxTileZoom,
    getRegionTileCoverage,
    type RegionTileCoverage,
} from '@/services/map/tileCoverage';
import { SmoothTileLayer } from './smoothTileLayer';
import { subscribeTheme } from '@/platform/useTheme';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { isNightSatellite, satelliteTileUrl } from '../satellite';

class SatelliteLayer extends SmoothTileLayer {
    private unsubscribe?: () => void;

    constructor(private readonly region: string, options: L.TileLayerOptions, coverage: RegionTileCoverage) {
        super(getTileResourceUrl(`${region}/light/{z}/{x}_{y}.webp`, 'satellite'), options, coverage);
    }

    override getTileUrl(coords: L.Coords) {
        const { z, x, y } = coords;
        return satelliteTileUrl(this.region, this.coverage, z, x, y);
    }

    override onAdd(map: L.Map) {
        let night = isNightSatellite();
        const refresh = () => {
            const next = isNightSatellite();
            if (night === next) return;
            night = next;
            // Leaflet redraw() uses the fractional camera zoom as a tile key.
            // Reattach only this grid so Leaflet selects its integer native level.
            this.removeFrom(map).addTo(map);
        };
        const stopTheme = subscribeTheme(refresh);
        const stopPrefs = useUiPrefsStore.subscribe((state, previous) => {
            if (state.prefsSatelliteTheme !== previous.prefsSatelliteTheme ||
                state.satelliteOverride !== previous.satelliteOverride) refresh();
        });
        this.unsubscribe = () => { stopTheme(); stopPrefs(); };
        return super.onAdd(map);
    }

    override onRemove(map: L.Map) {
        this.unsubscribe?.();
        return super.onRemove(map);
    }
}

/** Shared tile rules for the main map and the passive preview minimap. */
export const createMapTileLayer = (
    region: string,
    source: TileSource,
    suffix: string,
    maxZoom: number,
): L.TileLayer => {
    const coverage = getRegionTileCoverage(region, source);
    const options: L.TileLayerOptions = {
        tileSize: TILE_SIZE,
        noWrap: true,
        pane: 'tilePane',
        zIndex: suffix ? 2 : 1,
        maxNativeZoom: getMaxTileZoom(coverage, [suffix]),
        maxZoom: Math.ceil(maxZoom),
        errorTileUrl:
            'data:image/webp;base64,UklGRhYAAABXRUJQVlA4TAoAAAAvAAAAAP8B/wE=',
    };
    if (source === 'satellite' && Object.values(coverage.zooms).some(zoom => zoom.light)) {
        return new SatelliteLayer(region, options, coverage);
    }
    return new SmoothTileLayer(
        getTileResourceUrl(`${region}/{z}/{x}_{y}${suffix}.webp`, source),
        options,
        coverage,
        suffix,
    );
};
