import React, { useEffect, useRef } from 'react';
import useRegion from '@/store/region';
import { preloadMapFonts } from '@/locale';
import { loadRegionMarkers } from '@/data/marker';
import { preloadMapTiles } from '@/services/map/preload';
import { RegionMenu } from '@/component/regionSwitch/regionSwitch';
import { activePlanarView, resolveRegionView, useLayerStore } from '@/store/layer';
import type { MapScope, MapView } from '@/services/routing/mapView';

const RegionContainer: React.FC<{
    isSidebarOpen: boolean;
    onSelectView?: (view: MapView, scope: MapScope) => void;
}> = ({ isSidebarOpen, onSelectView }) => {
    const {
        currentRegionKey,
        currentSubregionKey,
        subregionSwitchRequest,
        requestSubregionSwitch,
    } = useRegion();
    const tilePreload = useRef<{ key: string; cancel: () => void } | undefined>(undefined);
    const preloadRegion = (key: string) => {
        if (key === currentRegionKey) return;
        if (tilePreload.current?.key !== key) {
            tilePreload.current?.cancel();
            tilePreload.current = { key, cancel: preloadMapTiles(key) };
        }
        // These loaders own deduplication and the current locale. Do not let an
        // earlier hover suppress a retry or a newly selected language's fonts.
        void Promise.all([loadRegionMarkers(key), preloadMapFonts(key)]).catch(() => undefined);
    };
    useEffect(() => () => tilePreload.current?.cancel(), []);
    const selectRegion = (key: string, subregion?: string) => {
        const active = activePlanarView(currentRegionKey);
        const view = resolveRegionView(key, active);
        const scope: MapScope = { regionKey: key, subregionKey: subregion ?? null,
            ...(view === 'layers' && subregion ? { layerMode: 'region' } : {}) };
        if (key === currentRegionKey) {
            tilePreload.current?.cancel();
            tilePreload.current = undefined;
            if (subregion) {
                if (onSelectView && view !== active) onSelectView(view, scope);
                else requestSubregionSwitch(subregion);
            }
            return;
        }
        if (view !== 'layers' || !onSelectView) preloadRegion(key);
        if (onSelectView) onSelectView(view, scope);
        else {
            useLayerStore.getState().setRegionView(key, view === 'layers' ? 'map' : view);
            useRegion.setState({ currentRegionKey: key, currentSubregionKey: subregion ?? null,
                subregionSwitchRequest: subregion ?? null });
        }
    };
    return <RegionMenu
        currentRegionKey={currentRegionKey}
        currentSubregionKey={subregionSwitchRequest ?? currentSubregionKey}
        isSidebarOpen={isSidebarOpen}
        onSelect={selectRegion}
        onPreload={preloadRegion}
    />;
};

export { RegionContainer };
export { SubregionSwitch } from '@/component/regionSwitch/regionSwitch';
export type { SubregionSwitchItem } from '@/component/regionSwitch/regionSwitch';
