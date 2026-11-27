// states store for map view states(continuously use)
import { IMapView } from '@/services/map/types';
import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import L from 'leaflet';
import { useUiPrefsStore } from './uiPrefs';
import { createConditionalStorage } from '@/platform/storage';
import { REGION_DICT } from '@/data/map';
import { hasLayerPreview } from '@/services/routing/mapView';

type Position = [number, number, number];

export interface LayerCamera {
    eye: Position;
    target: Position;
    height: number;
}

export interface LayerView extends LayerCamera {
    floor: number | null;
    overview?: LayerCamera;
}

export interface LayerSnapshot {
    regionKey: string;
    subregionKey: string;
    level: string;
    view: LayerView;
}

const isPosition = (value: unknown): value is Position =>
    Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);

const isLayerCamera = (camera: LayerCamera | undefined): camera is LayerCamera =>
    Boolean(camera && isPosition(camera.eye) && isPosition(camera.target) &&
        !camera.eye.every((value, i) => value === camera.target[i]) &&
        Number.isFinite(camera.height) && camera.height > 0);

const isLayerSnapshot = (snapshot: LayerSnapshot | undefined): snapshot is LayerSnapshot =>
    Boolean(snapshot && hasLayerPreview(snapshot.regionKey) &&
        REGION_DICT[snapshot.regionKey].subregions.includes(snapshot.subregionKey) &&
        typeof snapshot.level === 'string' && isLayerCamera(snapshot.view) &&
        (snapshot.view.floor === null || Number.isInteger(snapshot.view.floor)) &&
        (snapshot.view.overview === undefined || isLayerCamera(snapshot.view.overview)));

interface IViewStateStore {
    viewStates: Record<string, IMapView>;
    saveViewState: (region: string, map: L.Map) => void;
    getViewState: (region: string) => IMapView | undefined;
    layerViews: Record<string, LayerSnapshot>;
    lastLayerSubregion?: string;
    saveLayerView: (snapshot: LayerSnapshot | undefined) => void;
    getLayerView: (subregion?: string) => LayerSnapshot | undefined;
    clearAllViewStates: () => void;
}

const useViewState = create<IViewStateStore>()(
    persist(
        (set, get) => ({
            // declare viewStates
            viewStates: {},
            layerViews: {},

            saveViewState: (region, map) => {
                if (!map) return;

                const center = map.getCenter();
                const zoom = map.getZoom();

                set((state) => ({
                    viewStates: {
                        ...state.viewStates,
                        [region]: { lat: center.lat, lng: center.lng, zoom },
                    },
                }));
            },

            getViewState: (region) => {
                return get().viewStates[region] || undefined;
            },

            saveLayerView: (snapshot) => {
                if (!snapshot || !useUiPrefsStore.getState().prefsViewStateEnabled) return;
                const { layerViews, lastLayerSubregion } = get();
                const key = snapshot.subregionKey;
                if (lastLayerSubregion === key && JSON.stringify(layerViews[key]) === JSON.stringify(snapshot)) return;
                set({ layerViews: { ...layerViews, [key]: snapshot }, lastLayerSubregion: key });
            },

            getLayerView: (subregion) => {
                if (!useUiPrefsStore.getState().prefsViewStateEnabled) return undefined;
                const { layerViews, lastLayerSubregion } = get();
                const key = subregion ?? lastLayerSubregion;
                const snapshot = key ? layerViews[key] : undefined;
                return isLayerSnapshot(snapshot) && snapshot.subregionKey === key ? snapshot : undefined;
            },

            clearAllViewStates: () => {
                set({ viewStates: {}, layerViews: {}, lastLayerSubregion: undefined });
            },
        }),
        {
            name: 'map-view-states',
            storage: createJSONStorage(() => createConditionalStorage(
                localStorage,
                () => useUiPrefsStore.getState().prefsViewStateEnabled,
            )),
            merge: (persistedState, currentState) => {
                const persisted = persistedState as Partial<IViewStateStore> | null;
                // Only restore if preference is enabled
                if (useUiPrefsStore.getState().prefsViewStateEnabled && persisted) {
                    return {
                        ...currentState,
                        viewStates: persisted.viewStates ?? {},
                        layerViews: persisted.layerViews ?? {},
                        lastLayerSubregion: persisted.lastLayerSubregion,
                    };
                }
                return currentState;
            },
        },
    ),
);

// Auto-restore when preference is enabled
useUiPrefsStore.subscribe((state, prevState) => {
    if (state.prefsViewStateEnabled && !prevState.prefsViewStateEnabled) {
        void useViewState.persist.rehydrate();
    }
});

export default useViewState;
