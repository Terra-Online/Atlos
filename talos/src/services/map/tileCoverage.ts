import tileCoverageData from '@/data/map/tileCoverage.json';
import satelliteCoverageData from '@/data/map/satelliteCoverage.json';
import type { TileSource } from '@/services/assets/resource';
import { getTileLayers } from '@/data/map/tiles';

export { getMaxTileZoom } from '@/data/map/tiles';

export type ZoomTileCoverage = Record<string, Record<string, number[]>>;

export interface RegionTileCoverage {
    zooms: Record<string, ZoomTileCoverage>;
}

interface TileCoverageData {
    version: number;
    regions: Record<string, Record<string, ZoomTileCoverage>>;
}

// The camera and floor logic use the empty layer key for the base surface.
// Keep light and night available for URL selection without copying any rows.
function satelliteRegions(data: TileCoverageData): TileCoverageData['regions'] {
    return Object.fromEntries(Object.entries(data.regions).map(([id, zooms]) => {
        const levels = Object.entries(zooms).map(([level, layers]) =>
            [level, layers.light ? { ...layers, '': layers.light } : layers] as const);
        return [id, Object.fromEntries(levels)];
    }));
}

const regions: Record<TileSource, TileCoverageData['regions']> = {
    clips: tileCoverageData.regions,
    satellite: satelliteRegions(satelliteCoverageData),
};

export const getRegionTileCoverage = (regionId: string, source: TileSource = 'clips'): RegionTileCoverage => {
    const zooms = regions[source][regionId];
    if (!zooms) {
        throw new Error(`Tile coverage not found for region: ${regionId}`);
    }
    return { zooms };
};

const availableLayers = Object.fromEntries(Object.entries(regions.clips)
    .map(([regionId, zooms]) => [regionId, getTileLayers({ zooms })]));
const baseLayers = getTileLayers({ zooms: {} });

/** Floor availability always follows standard imagery, including in satellite mode. */
export const getAvailableLayers = (regionId: string) => availableLayers[regionId] ?? baseLayers;

export const hasSatelliteTiles = (regionId: string, layer: '' | 'night' = ''): boolean =>
    Object.values(regions.satellite[regionId] ?? {}).some((zoom) =>
        Object.values(zoom[layer] ?? {}).some((ranges) => ranges.length > 0),
    );

const isXInRanges = (x: number, ranges: number[]) => {
    let left = 0;
    let right = Math.floor(ranges.length / 2) - 1;

    while (left <= right) {
        const middle = Math.floor((left + right) / 2);
        const start = ranges[middle * 2];
        const end = ranges[middle * 2 + 1];

        if (x < start) {
            right = middle - 1;
        } else if (x > end) {
            left = middle + 1;
        } else {
            return true;
        }
    }

    return false;
};

export const hasTileInCoverage = (
    coverage: RegionTileCoverage,
    zoom: number,
    x: number,
    y: number,
    suffix: string,
): boolean => {
    const rowRanges = coverage.zooms[String(zoom)]?.[suffix]?.[String(y)];
    return Boolean(rowRanges?.length && isXInRanges(x, rowRanges));
};

/** Shared source selection for the main map, its warmup and passive preview map. */
export const resolveTileSource = (region: string, layer: string, satellite: boolean): TileSource =>
    layer === 'M' && satellite && hasSatelliteTiles(region) ? 'satellite' : 'clips';
