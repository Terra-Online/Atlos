import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { LAYER_ORDER } from '@/data/map/tiles';
import { hasLayerPreview, supportedMapView, type MapView, type PreviewMode } from '@/services/routing/mapView';
import useRegion from './region';

export type LayerType = (typeof LAYER_ORDER)[number];

interface LayerState {
    currentLayer: LayerType;
    setCurrentLayer: (layer: LayerType) => void;
    satellite: boolean;
    setSatellite: (enabled: boolean) => void;
    regionViews: Record<string, MapView>;
    layerModes: Record<string, PreviewMode>;
    setRegionView: (regionKey: string, view: MapView, remember?: boolean) => void;
    setLayerMode: (regionKey: string, mode: PreviewMode) => void;
}

export function resolveRegionView(regionKey: string, inherit: MapView): MapView {
    return supportedMapView(regionKey, useLayerStore.getState().regionViews[regionKey] ?? inherit);
}

export function activePlanarView(regionKey: string): 'map' | 'satellite' {
    const { satellite, currentLayer } = useLayerStore.getState();
    return satellite && currentLayer === 'M' && supportedMapView(regionKey, 'satellite') === 'satellite'
        ? 'satellite' : 'map';
}

export function resolveLayerMode(regionKey: string, override?: PreviewMode): PreviewMode {
    return override ?? useLayerStore.getState().layerModes[regionKey] ?? 'region';
}

function readModes<T extends string>(value: unknown, modes: readonly T[]): Record<string, T> {
    const entries: [string, unknown][] = Object.entries(value && typeof value === 'object' ? value : {});
    return Object.fromEntries(entries.filter((entry): entry is [string, T] => {
        const [key, mode] = entry;
        return key !== '__proto__' && modes.some((allowed) => allowed === mode);
    }));
}

export const useLayerStore = create<LayerState>()(
    persist(
        (set, get) => ({
            currentLayer: 'M',
            setCurrentLayer: (layer) => set({ currentLayer: layer }),
            satellite: false,
            setSatellite: (satellite) => set(satellite ? { satellite, currentLayer: 'M' } : { satellite }),
            regionViews: {},
            layerModes: {},
            setRegionView: (regionKey, requested, remember = true) => {
                const view = supportedMapView(regionKey, requested);
                const satellite = view === 'satellite';
                const { regionViews, currentLayer } = get();
                set({
                    satellite,
                    currentLayer: satellite ? 'M' : currentLayer,
                    regionViews: remember && regionViews[regionKey] !== view
                        ? { ...regionViews, [regionKey]: view } : regionViews,
                });
            },
            setLayerMode: (regionKey, mode) => {
                const { layerModes } = get();
                if (hasLayerPreview(regionKey) && layerModes[regionKey] !== mode) {
                    set({ layerModes: { ...layerModes, [regionKey]: mode } });
                }
            },
        }),
        {
            name: 'atlos-layer-storage',
            merge: (stored, current) => {
                const saved = stored as Partial<LayerState> | undefined;
                const regionViews = readModes(saved?.regionViews, ['map', 'satellite', 'layers'] as const);
                const regionKey = useRegion.getState().currentRegionKey;
                if (saved?.regionViews === undefined && saved?.satellite === true) {
                    regionViews[regionKey] = supportedMapView(regionKey, 'satellite');
                }
                return {
                    ...current,
                    currentLayer: saved?.currentLayer && LAYER_ORDER.includes(saved.currentLayer) ? saved.currentLayer : current.currentLayer,
                    satellite: saved?.satellite === true,
                    regionViews,
                    layerModes: readModes(saved?.layerModes, ['region', 'mesh', 'dial'] as const),
                };
            },
        }
    )
);

export const useCurrentLayer = () => useLayerStore((state) => state.currentLayer);
export const useSetCurrentLayer = () => useLayerStore((state) => state.setCurrentLayer);

export const getLayerTier = (layer: LayerType): number => {
    if (layer === 'M') return 0;
    const tier = Number(layer.slice(1));
    return layer.startsWith('B') ? -tier : tier;
};

export const getLayerByTier = (tier: number): LayerType | null => {
    const normalizedTier = Math.trunc(tier);
    const layer = normalizedTier === 0
        ? 'M'
        : `${normalizedTier < 0 ? 'B' : 'L'}${Math.abs(normalizedTier)}`;
    return LAYER_ORDER.includes(layer as LayerType) ? layer as LayerType : null;
};

// Helper to convert layer type to tile suffix
export const getLayerTileSuffix = (layer: LayerType): string => {
    if (layer === 'M') return '';
    return `_${layer.toLowerCase()}`;
};
