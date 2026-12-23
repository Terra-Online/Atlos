import { useEffect, useMemo, useState } from 'react';
import { HeatmapHttpError, readManifest, readRaster, type HeatmapWindow, type Raster } from '@/services/heatmap/client';
import type { Scene } from '@/services/heatmap/scenes';

const emptyRasters: readonly Raster[] = [];

export function useHeatmap(scenes: readonly Scene[]) {
    const [period, setPeriod] = useState<HeatmapWindow>('current');
    const request = useMemo(() => (scenes.length ? { scenes, period } : undefined), [scenes, period]);
    const [result, setResult] = useState<{ request: NonNullable<typeof request>; rasters: readonly Raster[] }>();

    useEffect(() => {
        if (!request) return;
        const { scenes, period } = request;
        const controller = new AbortController();
        const { signal } = controller;
        const loaded: Raster[] = [];
        const queue = scenes.values();
        const load = async (scene: Scene, cache?: RequestCache) => {
            const manifest = await readManifest(scene, period, signal, cache);
            signal.throwIfAborted();
            return readRaster(scene, manifest, signal, cache);
        };
        const worker = async () => {
            for (const scene of queue) {
                if (signal.aborted) return;
                try {
                    const raster = await load(scene).catch((error: unknown) => {
                        // A snapshot can expire between the manifest and its tiles.
                        if (!signal.aborted && error instanceof HeatmapHttpError && error.status === 404) {
                            return load(scene, 'reload');
                        }
                        throw error;
                    });
                    if (raster && !signal.aborted) {
                        loaded.push(raster);
                        setResult({ request, rasters: [...loaded] });
                    }
                } catch {
                    // Other scenes can still be displayed.
                }
            }
        };
        for (let i = 0; i < Math.min(4, scenes.length); i++) void worker();
        return () => controller.abort();
    }, [request]);

    return { period, setPeriod, rasters: request && result?.request === request ? result.rasters : emptyRasters } as const;
}
