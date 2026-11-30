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

export interface WorldView {
    target: Position;
    // Legacy snapshots measured zoom against Terrain's unscaled board extent.
    zoom: number;
    eye?: Position;
    height?: number;
    version?: 2;
}

export interface DialView {
    center: [number, number];
    size: number;
    orbitPitch: number;
    orbitYaw: number;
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

const isWorldView = (view: WorldView | undefined): view is WorldView =>
    Boolean(view && isPosition(view.target) && Number.isFinite(view.zoom) && view.zoom > 0 &&
        (view.version === undefined || view.version === 2) &&
        (view.eye === undefined || (isPosition(view.eye) && !view.eye.every((value, i) => value === view.target[i]))) &&
        (view.height === undefined || (Number.isFinite(view.height) && view.height > 0)));

const isDialView = (view: DialView | undefined): view is DialView =>
    Boolean(view && Array.isArray(view.center) && view.center.length === 2 && view.center.every(Number.isFinite) &&
        Number.isFinite(view.size) && view.size > 0 &&
        Number.isFinite(view.orbitPitch) && Number.isFinite(view.orbitYaw));

interface IViewStateStore {
    viewStates: Record<string, IMapView>;
    saveViewState: (region: string, map: L.Map) => void;
    getViewState: (region: string) => IMapView | undefined;
    layerViews: Record<string, LayerSnapshot>;
    lastLayerSubregion?: string;
    saveLayerView: (snapshot: LayerSnapshot | undefined) => void;
    getLayerView: (subregion?: string) => LayerSnapshot | undefined;
    getRegionLayerView: (regionKey: string) => LayerSnapshot | undefined;
    worldViews: Record<string, WorldView>;
    dialViews: Record<string, DialView>;
    saveWorldView: (regionKey: string, view: WorldView | DialView) => void;
    getWorldView: (regionKey: string) => WorldView | undefined;
    getDialView: (regionKey: string) => DialView | undefined;
    clearAllViewStates: () => void;
}

const useViewState = create<IViewStateStore>()(
    persist(
        (set, get) => ({
            // declare viewStates
            viewStates: {},
            layerViews: {},
            worldViews: {},
            dialViews: {},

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
                const recentViews = { ...layerViews };
                delete recentViews[key];
                set({ layerViews: { ...recentViews, [key]: snapshot }, lastLayerSubregion: key });
            },

            getLayerView: (subregion) => {
                if (!useUiPrefsStore.getState().prefsViewStateEnabled) return undefined;
                const { layerViews, lastLayerSubregion } = get();
                const key = subregion ?? lastLayerSubregion;
                const snapshot = key ? layerViews[key] : undefined;
                return isLayerSnapshot(snapshot) && snapshot.subregionKey === key ? snapshot : undefined;
            },

            getRegionLayerView: (regionKey) => {
                const { getLayerView, layerViews } = get();
                const last = getLayerView();
                if (last?.regionKey === regionKey) return last;
                return Object.keys(layerViews).reverse().map(getLayerView).find((snapshot) => snapshot?.regionKey === regionKey);
            },

            saveWorldView: (regionKey, view) => {
                if (!hasLayerPreview(regionKey) || !useUiPrefsStore.getState().prefsViewStateEnabled) return;
                if ('target' in view) {
                    const key = `${regionKey}:mesh`;
                    const { worldViews } = get();
                    if (isWorldView(view) && JSON.stringify(worldViews[key]) !== JSON.stringify(view)) {
                        set({ worldViews: { ...worldViews, [key]: view } });
                    }
                } else {
                    const key = `${regionKey}:dial`;
                    const { dialViews } = get();
                    if (isDialView(view) && JSON.stringify(dialViews[key]) !== JSON.stringify(view)) {
                        set({ dialViews: { ...dialViews, [key]: view } });
                    }
                }
            },

            getWorldView: (regionKey) => {
                const view = get().worldViews[`${regionKey}:mesh`];
                return useUiPrefsStore.getState().prefsViewStateEnabled && hasLayerPreview(regionKey) && isWorldView(view) ? view : undefined;
            },

            getDialView: (regionKey) => {
                const view = get().dialViews[`${regionKey}:dial`];
                return useUiPrefsStore.getState().prefsViewStateEnabled && hasLayerPreview(regionKey) && isDialView(view) ? view : undefined;
            },

            clearAllViewStates: () => {
                set({ viewStates: {}, layerViews: {}, worldViews: {}, dialViews: {}, lastLayerSubregion: undefined });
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
                        worldViews: persisted.worldViews ?? {},
                        dialViews: persisted.dialViews ?? {},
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
