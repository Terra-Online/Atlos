import { useEffect, useLayoutEffect, useRef } from 'react';
import L from 'leaflet';
import { REGION_DICT } from '@/data/map';
import { convertEFPosition } from '@/services/endfield/locatorTransform';
import type { Raster } from '@/services/heatmap/client';
import { getRegionPlanarHeatmapScenes, noScenes, type Scene } from '@/services/heatmap/scenes';
import { ensureMapPane } from '@/services/map/panes';
import { bindRegionLifecycle, isRegionSwitching } from '@/services/map/regionLifecycle';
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
    const { currentRegionKey } = useRegion.getState();
    if (regionKey !== currentRegionKey || isRegionSwitching(map) || !Number.isFinite(map.getZoom())) return noScenes;
    return getRegionPlanarHeatmapScenes(REGION_DICT[regionKey]?.subregions ?? [], getLayerTier(useLayerStore.getState().currentLayer));
}

export type PlanarHeatmap = {
    enabled: boolean;
    rasters: readonly Raster[];
    onScenes: (scenes: readonly Scene[]) => void;
};

export function usePlanarHeatmap(map: L.Map | null, regionKey: string, heatmap?: PlanarHeatmap) {
    const { enabled, rasters, onScenes } = heatmap ?? {};
    const layer = useCurrentLayer();
    useEffect(() => {
        if (!map || !enabled || !onScenes) return;
        const refresh = () => onScenes(currentScenes(map, regionKey));
        const events = 'load moveend talos:layerSwitched';
        const unbind = bindRegionLifecycle(map, () => onScenes(noScenes), refresh);
        map.on(events, refresh);
        return () => {
            map.off(events, refresh);
            unbind();
        };
    }, [map, enabled, onScenes, regionKey, layer]);

    const overlaysRef = useRef(new Map<Raster, L.ImageOverlay>());
    useLayoutEffect(() => {
        const overlays = overlaysRef.current;
        return () => {
            overlays.forEach((overlay) => overlay.remove());
            overlays.clear();
        };
    }, [map]);

    useLayoutEffect(() => {
        if (!map) return;
        const overlays = overlaysRef.current;
        const activeScenes = enabled ? new Set(currentScenes(map, regionKey)) : null;
        const desired = activeScenes ? new Set(rasters?.filter((r) => activeScenes.has(r.scene))) : new Set<Raster>();
        for (const [raster, overlay] of overlays) {
            if (!desired.has(raster)) {
                overlay.remove();
                overlays.delete(raster);
            }
        }
        for (const raster of desired) {
            const overlay = overlays.get(raster) ?? imageOverlay(map, raster);
            if (!overlay) continue;
            overlays.set(raster, overlay);
            if (!map.hasLayer(overlay)) overlay.addTo(map);
        }
        const remove = () => overlays.forEach((overlay) => overlay.remove());
        const verify = () => {
            const scenes = new Set(currentScenes(map, regionKey));
            for (const [raster, overlay] of overlays) {
                if (!scenes.has(raster.scene)) overlay.remove();
                else if (!map.hasLayer(overlay)) overlay.addTo(map);
            }
        };
        const events = 'talos:regionSwitched talos:layerSwitched';
        map.on('talos:regionSwitchStart', remove);
        map.on(events, verify);
        return () => {
            map.off('talos:regionSwitchStart', remove);
            map.off(events, verify);
        };
    }, [map, enabled, rasters, regionKey, layer]);
}
