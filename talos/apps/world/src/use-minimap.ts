import { useCallback, useEffect, useRef, useState } from 'react';
import { usePresence } from '@/lib/dom/usePresence';
import { useRetryImport } from '@/lib/dom/useRetryImport';
import type { createMinimap, Sample } from './minimap';

type MapView = ReturnType<typeof createMinimap>;
type Route = Parameters<MapView['setRoute']>[0];

const loadMinimap = () => import('./minimap');
const key = 'world-minimap';

function initialPreference() {
    try {
        const value = localStorage.getItem(key);
        if (value === 'on' || value === 'off') return value === 'on';
    } catch {
        // Continue with the device default when storage is unavailable.
    }
    return typeof matchMedia === 'undefined' || !matchMedia('(pointer: coarse)').matches;
}

export function useMinimap(point: boolean, uiVisible: boolean) {
    const [preference, setPreference] = useState(initialPreference);
    const [reveal, setReveal] = useState(point);
    const enabled = reveal || preference;
    const shown = enabled && uiVisible;
    const minimap = useRetryImport(loadMinimap, shown);
    const { present, phase } = usePresence({
        open: shown && minimap !== null,
        exitDuration: 240,
    });
    const element = useRef<HTMLDivElement>(null);
    const map = useRef<MapView | null>(null);
    const camera = useRef<(() => Sample | null) | null>(null);
    const route = useRef<Route>(null);

    // Keep this separate from world-view. Camera autosave and a point's
    // temporary reveal must never overwrite a deliberate choice.
    const change = (value: boolean) => {
        setReveal(false);
        setPreference(value);
        try {
            localStorage.setItem(key, value ? 'on' : 'off');
        } catch {
            // The choice still applies to this window.
        }
    };

    const setRoute = useCallback((next: Route) => {
        route.current = next;
        map.current?.setRoute(next);
    }, []);
    const update = useCallback((read: (() => Sample | null) | null) => {
        camera.current = read;
        if (read) map.current?.update(read);
    }, []);

    // The scene, opener and camera are kept alive when only the map changes.
    useEffect(() => {
        const root = element.current;
        if (!present || !root || !minimap) return;
        const view = minimap.createMinimap(root);
        map.current = view;
        if (camera.current) view.update(camera.current);
        if (route.current) view.setRoute(route.current);
        return () => {
            view.destroy();
            map.current = null;
        };
    }, [present, minimap]);

    return { element, shown, present, phase, enabled, change, setReveal, setRoute, update };
}
