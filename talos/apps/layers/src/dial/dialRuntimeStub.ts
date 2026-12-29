import type { WorldRegion } from '../model/world';
import type { WorldLabel } from '../scene/world/worldScene';
import type { Geometry, Landmark } from '../model/region';
import type { DialView } from '@/store/viewState';

export interface DialRuntime {
    configure(regions: WorldRegion[], listeners: {
        onEnter: (subregion: string) => void;
        onFrame: (labels: Omit<WorldLabel, 'opacity'>[], width: number, height: number, size: number) => void;
        onHover: (subregion?: string) => void;
        pickLabel?: (x: number, y: number) => string | undefined;
        onViewChange: () => void;
    }): Promise<string[]>;
    addArea(subregion: string, ground: Geometry, landmark?: Landmark): Promise<void>;
    complete(): Promise<void>;
    setPaused(paused: boolean): void;
    select(subregion: string): void;
    reset(): void;
    setHover(subregion?: string): void;
    setSize(size: number): void;
    snapshotView(): DialView;
    restoreView(view: DialView): void;
    refresh(): void;
    maxSize(): number;
}

export function createDialRuntime(_canvas: HTMLCanvasElement, _assetBase: string, _regionKey: string) {
    return {
        ready: Promise.reject<DialRuntime>(new Error('The RegionMap3D renderer is unavailable')),
        dispose() {},
    };
}
