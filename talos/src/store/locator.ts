import { create } from 'zustand';
import type { RegionProfile } from '@/services/endfield';

export type LocatorViewMode = 'off' | 'tracking' | 'detached';

export type LocatorPosition = {
    lat: number;
    lng: number;
    gameX: number;
    gameY: number;
    gameZ: number;
    mapId: string;
    levelId: string;
    sequence: number;
    receivedAtMs: number;
    locatorProfile?: RegionProfile | null;
    regionKey?: string | null;
    subregionKey?: string | null;
};

type PlanarFocus = {
    lat: number;
    lng: number;
    regionKey: string;
    subregionKey: string | null;
};

interface LocatorState {
    viewMode: LocatorViewMode;
    lastPosition: LocatorPosition | null;
    pendingPlanarFocus: PlanarFocus | null;
    bannerKey: string | null;
    bindReq: number;
    authOpen: boolean;
    setViewMode: (mode: LocatorViewMode) => void;
    setLastPosition: (position: LocatorPosition | null) => void;
    setPendingPlanarFocus: (focus: PlanarFocus | null) => void;
    showBanner: (key: string) => void;
    clearBanner: () => void;
    reqBind: () => void;
    openAuth: () => void;
    closeAuth: () => void;
}

export const useLocatorStore = create<LocatorState>((set) => ({
    viewMode: 'off',
    lastPosition: null,
    pendingPlanarFocus: null,
    bannerKey: null,
    bindReq: 0,
    authOpen: false,
    setViewMode: (viewMode) => set(viewMode === 'off'
        ? { viewMode, lastPosition: null, pendingPlanarFocus: null }
        : { viewMode }),
    setLastPosition: (lastPosition) => set(lastPosition
        ? { lastPosition }
        : { lastPosition, pendingPlanarFocus: null }),
    setPendingPlanarFocus: (pendingPlanarFocus) => set({ pendingPlanarFocus }),
    showBanner: (bannerKey) => set({ bannerKey }),
    clearBanner: () => set({ bannerKey: null }),
    reqBind: () => set((state) => ({ bindReq: state.bindReq + 1 })),
    openAuth: () => set({ authOpen: true }),
    closeAuth: () => set({ authOpen: false }),
}));

export const LOCATOR_RETURN_CURRENT_EVENT = 'locator:return-current';
export const ENDFIELD_BINDING_REQUEST_EVENT = 'endfield-binding:request';

export type EndfieldBindingRequestDetail = {
    enableLocator?: boolean;
    onBound?: () => void | Promise<void>;
};

export const requestLocatorReturnCurrent = (): void => {
    window.dispatchEvent(new CustomEvent(LOCATOR_RETURN_CURRENT_EVENT));
};

export const requestEndfieldBinding = (detail: EndfieldBindingRequestDetail = {}): void => {
    window.dispatchEvent(new CustomEvent<EndfieldBindingRequestDetail>(
        ENDFIELD_BINDING_REQUEST_EVENT,
        { detail },
    ));
};
