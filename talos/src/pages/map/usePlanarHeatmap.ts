import { useEffect, useLayoutEffect } from 'react';
import L from 'leaflet';
import { REGION_DICT } from '@/data/map';
import { convertEFPosition } from '@/services/endfield/locatorTransform';
import type { Raster } from '@/services/heatmap/client';
import { getPlanarHeatmapScenes, noScenes, type Scene } from '@/services/heatmap/scenes';
import { ensureMapPane } from '@/services/map/panes';
import { bindRegionLifecycle, isRegionSwitching } from '@/services/map/regionLifecycle';
import { resolveSubregionAtLocation } from '@/services/map/subregionArea';
import { getLayerTier, useCurrentLayer, useLayerStore } from '@/store/layer';
import useRegion from '@/store/region';

function imageOverlay(map: L.Map, raster: Raster) {
    const { width, height, scene, pixels } = raster;
    const [minX, minZ, maxX, maxZ] = raster.bounds;
    const project = (x: number, z: number): L.LatLngTuple => {
        const { mapX, mapZ } = convertEFPosition({ mapId: scene.mapId, levelId: scene.levelId, isOnline: true, pos: { x, y: 0, z } });
        return [mapZ, mapX];
    };
    const bounds = L.latLngBounds(project(minX, minZ), project(maxX, maxZ));
    const canvas = map.getContainer().ownerDocument.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    const image = ctx.createImageData(width, height);
    const stride = width * 4;
    // The top of a Leaflet image is north, which is increasing locator Z.
    for (let row = 0; row < height; row++) {
        image.data.set(pixels.subarray(row * stride, (row + 1) * stride), (height - 1 - row) * stride);
    }
    ctx.putImageData(image, 0, 0);
    return L.imageOverlay(canvas.toDataURL(), bounds, {
        pane: ensureMapPane(map, 'heatmap'), interactive: false, alt: '', className: 'map-heatmap-raster',
    });
}

function currentScenes(map: L.Map, regionKey: string): readonly Scene[] {
    const { currentRegionKey, currentSubregionKey } = useRegion.getState();
    if (regionKey !== currentRegionKey || isRegionSwitching(map) || !Number.isFinite(map.getZoom())) return noScenes;
    const subregions = REGION_DICT[regionKey]?.subregions ?? [];
    const current = subregions.length === 1 ? subregions[0] :
        resolveSubregionAtLocation(map, regionKey, map.getCenter()) ?? currentSubregionKey;
    return current ? getPlanarHeatmapScenes(current, getLayerTier(useLayerStore.getState().currentLayer)) : noScenes;
}

export type PlanarHeatmap = {
    enabled: boolean;
    raster?: Raster;
    onScenes: (scenes: readonly Scene[]) => void;
};

export function usePlanarHeatmap(map: L.Map | null, regionKey: string, heatmap?: PlanarHeatmap) {
    const { enabled, raster, onScenes } = heatmap ?? {};
    const layer = useCurrentLayer();
    useEffect(() => {
        if (!map || !enabled || !onScenes) return;
        const refresh = () => onScenes(currentScenes(map, regionKey));
        const events = 'moveend talos:layerSwitched talos:subregionSwitched';
        const unbind = bindRegionLifecycle(map, () => onScenes(noScenes), refresh);
        map.on(events, refresh);
        return () => {
            map.off(events, refresh);
            unbind();
        };
    }, [map, enabled, onScenes, regionKey, layer]);

    useLayoutEffect(() => {
        if (!map || !raster || !enabled || !currentScenes(map, regionKey).includes(raster.scene)) return;
        const overlay = imageOverlay(map, raster);
        if (!overlay) return;
        const remove = () => { overlay.remove(); };
        const verify = () => {
            if (currentScenes(map, regionKey).includes(raster.scene)) {
                if (!map.hasLayer(overlay)) overlay.addTo(map);
            } else remove();
        };
        const events = 'moveend talos:regionSwitched talos:layerSwitched talos:subregionSwitched';
        map.on('talos:regionSwitchStart', remove);
        map.on(events, verify);
        overlay.addTo(map);
        return () => {
            map.off('talos:regionSwitchStart', remove);
            map.off(events, verify);
            remove();
        };
    }, [map, enabled, raster, regionKey, layer]);
}
