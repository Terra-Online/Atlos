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

export type LocatorConfirmation = {
    binding: string;
    sequence: number;
    isLive: () => boolean;
};

export const locatorMovement = (from: LocatorPosition, to: LocatorPosition) =>
    Math.hypot(to.gameX - from.gameX, to.gameZ - from.gameZ) >= 0.20 - 1e-9 ||
    Math.abs(to.gameY - from.gameY) >= 0.40 - 1e-9;

type PlanarFocus = {
    lat: number;
    lng: number;
    regionKey: string;
    subregionKey: string | null;
};

interface LocatorState {
    viewMode: LocatorViewMode;
    lastPosition: LocatorPosition | null;
    previousPosition: LocatorPosition | null;
    detachAnchor: LocatorPosition | null;
    positionBinding: string | null;
    suspension: { binding: string } | null;
    confirmation: LocatorConfirmation | null;
    pendingPlanarFocus: PlanarFocus | null;
    bannerKey: string | null;
    bindReq: number;
    configReq: number;
    authOpen: boolean;
    setViewMode: (mode: LocatorViewMode) => void;
    setLastPosition: (position: LocatorPosition | null, mode?: LocatorViewMode) => void;
    resetForBindingSwitch: (binding: string | null) => void;
    setPendingPlanarFocus: (focus: PlanarFocus | null) => void;
    showBanner: (key: string) => void;
    clearBanner: () => void;
    reqBind: () => void;
    consumeBindReq: () => boolean;
    reqConfig: () => void;
    consumeConfigReq: () => boolean;
    openAuth: () => void;
    closeAuth: () => void;
}

const clearedPosition = {
    lastPosition: null,
    previousPosition: null,
    detachAnchor: null,
    confirmation: null,
    pendingPlanarFocus: null,
};

export const useLocatorStore = create<LocatorState>((set, get) => ({
    viewMode: 'off',
    ...clearedPosition,
    positionBinding: null,
    suspension: null,
    bannerKey: null,
    bindReq: 0,
    configReq: 0,
    authOpen: false,
    setViewMode: (viewMode) => set((state) => viewMode === 'off'
        ? { viewMode, ...clearedPosition }
        : { viewMode, detachAnchor: viewMode === 'detached' ? state.lastPosition : null }),
    setLastPosition: (lastPosition, mode) => set((state) => lastPosition && state.lastPosition &&
        lastPosition.sequence <= state.lastPosition.sequence ? state : lastPosition ? {
        lastPosition,
        previousPosition: state.lastPosition,
        confirmation: null,
        viewMode: mode ?? state.viewMode,
        detachAnchor: (mode ?? state.viewMode) === 'detached' ? state.detachAnchor ?? lastPosition : null,
    } : clearedPosition),
    resetForBindingSwitch: (positionBinding) => set({ positionBinding, ...clearedPosition }),
    setPendingPlanarFocus: (pendingPlanarFocus) => set({ pendingPlanarFocus }),
    showBanner: (bannerKey) => set({ bannerKey }),
    clearBanner: () => set({ bannerKey: null }),
    reqBind: () => set((state) => ({ bindReq: state.bindReq + 1 })),
    consumeBindReq: () => {
        if (get().bindReq === 0) return false;
        set({ bindReq: 0 });
        return true;
    },
    reqConfig: () => set((state) => ({ configReq: state.configReq + 1 })),
    consumeConfigReq: () => {
        if (get().configReq === 0) return false;
        set({ configReq: 0 });
        return true;
    },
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
