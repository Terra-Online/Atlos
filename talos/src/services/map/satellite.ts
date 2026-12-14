import { getTheme } from '@/platform/useTheme';
import { getTileResourceUrl } from '@/services/assets/resource';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { hasTileInCoverage, type RegionTileCoverage } from './tileCoverage';

export const isNightSatellite = (prefs = useUiPrefsStore.getState(), theme = getTheme()) =>
    (prefs.satelliteOverride ?? (prefs.prefsSatelliteTheme ? theme : 'light')) === 'dark';

/** Day coverage defines the camera bounds. Night artwork can be partial. */
export const satelliteTileUrl = (region: string, coverage: RegionTileCoverage, z: number, x: number, y: number) => {
    const night = isNightSatellite() && hasTileInCoverage(coverage, z, x, y, 'night');
    const directory = night ? 'night/' : coverage.zooms[z]?.light ? 'light/' : '';
    return getTileResourceUrl(`${region}/${directory}${z}/${x}_${y}.webp`, 'satellite');
};
