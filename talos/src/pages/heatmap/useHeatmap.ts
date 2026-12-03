import { useEffect, useMemo, useState } from 'react';
import { HeatmapHttpError, readManifest, readRaster, type HeatmapWindow, type Raster } from '@/services/heatmap/client';
import type { Scene } from '@/services/heatmap/scenes';

type Retry = { scene: Scene | undefined; period: HeatmapWindow };
type Request = { scene: Scene; period: HeatmapWindow; attempt: Retry | undefined };
type Status = 'ready' | 'empty' | 'error';

export function useHeatmap(scene: Scene | undefined) {
    const [period, setPeriod] = useState<HeatmapWindow>('90d');
    const [attempt, setAttempt] = useState<Retry>();
    const request = useMemo(() => scene && { scene, period, attempt }, [scene, period, attempt]);
    const [result, setResult] = useState<{ request: Request; status: Status; raster?: Raster }>();

    useEffect(() => {
        if (!request) return;
        const { scene, period, attempt } = request;
        const controller = new AbortController();
        const { signal } = controller;
        const load = async (cache?: RequestCache) => {
            const manifest = await readManifest(scene, period, signal, cache);
            signal.throwIfAborted();
            return readRaster(scene, manifest, signal, cache);
        };

        const reload = attempt?.scene === scene && attempt.period === period;
        void load(reload ? 'reload' : undefined).catch((error: unknown) => {
            if (!signal.aborted && error instanceof HeatmapHttpError && error.status === 404) {
                // A snapshot can expire between the manifest and its tiles.
                return load('reload');
            }
            throw error;
        }).then((raster) => {
            if (!signal.aborted) setResult({ request, status: raster ? 'ready' : 'empty', raster: raster ?? undefined });
        }).catch(() => {
            if (!signal.aborted) setResult({ request, status: 'error' });
        });
        return () => controller.abort();
    }, [request]);

    const current = request && result?.request === request ? result : undefined;
    return {
        period,
        setPeriod,
        status: request ? current?.status ?? 'loading' : 'unavailable',
        raster: current?.raster,
        retry: () => setAttempt({ scene, period }),
    } as const;
}
