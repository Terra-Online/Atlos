import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { ZoomMap } from '@/pages/scale/scale';
import styles from '@/pages/scale/scale.module.scss';

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const calcScale = (z: number, min: number, max: number) => max > min ? clamp((z - min) / (max - min), 0, 1) : 0;

const ScaleMobile = ({ map }: { map: ZoomMap }) => {
    const [dragging, setDragging] = useState(false);

    const wrapRef = useRef<HTMLDivElement>(null);
    const scalerRef = useRef<HTMLDivElement>(null);
    const zoomLevelRef = useRef(0);
    const touchStartRef = useRef<number | null>(null);
    const initialZoomRef = useRef<number | null>(null);
    const draggingWasEnabledRef = useRef(false);
    const zoomFrameRef = useRef<number | null>(null);
    const pendingZoomRef = useRef<number | null>(null);

    const setUIScale = useCallback((s: number) => {
        const style = scalerRef.current?.style;
        const scale = String(s);
        if (style && style.getPropertyValue('--scale') !== scale) {
            style.setProperty('--scale', scale);
        }
    }, []);

    const snapZoom = useCallback(
        (z: number) => {
            const min = map.getMinZoom();
            const max = map.getMaxZoom();
            const clamped = clamp(z, min, max);
            const snap = map.options.zoomSnap ?? 0;
            if (snap <= 0) return clamped;
            return clamp(Math.round(clamped / snap) * snap, min, max);
        },
        [map]
    );

    const cancelPendingZoom = useCallback(() => {
        if (zoomFrameRef.current !== null) {
            cancelAnimationFrame(zoomFrameRef.current);
            zoomFrameRef.current = null;
        }
    }, []);

    const scheduleZoom = useCallback((zoom: number) => {
        pendingZoomRef.current = zoom;
        if (zoomFrameRef.current !== null || !map) return;

        zoomFrameRef.current = requestAnimationFrame(() => {
            zoomFrameRef.current = null;
            const pendingZoom = pendingZoomRef.current;
            pendingZoomRef.current = null;
            if (pendingZoom !== null) {
                map.setZoom(pendingZoom, { animate: false });
            }
        });
    }, [map]);

    // --- Touch handlers ---
    const onTouchStart = useCallback((e: React.TouchEvent) => {
        e.stopPropagation();
        cancelPendingZoom();
        pendingZoomRef.current = null;
        if (touchStartRef.current === null) draggingWasEnabledRef.current = map?.dragging.enabled() ?? false;
        map?.dragging.disable();
        setDragging(true);
        const y = e.touches[0].clientY;
        touchStartRef.current = y;
        initialZoomRef.current = zoomLevelRef.current;
    }, [map, cancelPendingZoom]);

    const onTouchMove = useCallback((e: React.TouchEvent) => {
        e.stopPropagation();
        if (touchStartRef.current === null || !wrapRef.current || initialZoomRef.current === null) return;
        const deltaY = touchStartRef.current - e.touches[0].clientY;
        const h = wrapRef.current.getBoundingClientRect().height || 1;
        const min = map.getMinZoom();
        const max = map.getMaxZoom();
        const dz = (deltaY / h) * (max - min);
        const newZoom = clamp(initialZoomRef.current + dz, min, max);
        setUIScale(calcScale(newZoom, min, max));
        scheduleZoom(newZoom);
    }, [map, setUIScale, scheduleZoom]);

    const onTouchEnd = useCallback(() => {
        if (!map) return;
        cancelPendingZoom();
        const clamped = snapZoom(pendingZoomRef.current ?? map.getZoom());
        pendingZoomRef.current = null;
        map.setZoom(clamped, { animate: true });
        zoomLevelRef.current = clamped;
        setUIScale(calcScale(clamped, map.getMinZoom(), map.getMaxZoom()));
        setDragging(false);
        if (draggingWasEnabledRef.current) map.dragging.enable();
        draggingWasEnabledRef.current = false;
        touchStartRef.current = null;
        initialZoomRef.current = null;
    }, [map, snapZoom, setUIScale, cancelPendingZoom]);

    // --- Sync with map zoom ---
    useEffect(() => {
        const sync = () => {
            const z = map.getZoom();
            zoomLevelRef.current = z;
            setUIScale(calcScale(z, map.getMinZoom(), map.getMaxZoom()));
        };
        sync();
        map.on('zoom', sync);
        map.on('zoomend', sync);
        map.on('talos:regionSwitched', sync);
        return () => {
            map.off('zoom', sync);
            map.off('zoomend', sync);
            map.off('talos:regionSwitched', sync);
        };
    }, [map, setUIScale]);

    useEffect(() => () => {
        cancelPendingZoom();
        // A responsive layout change can remove the mobile control mid-touch.
        // Release only the dragging lock acquired by this gesture.
        if (draggingWasEnabledRef.current) map?.dragging.enable();
        draggingWasEnabledRef.current = false;
        touchStartRef.current = null;
        initialZoomRef.current = null;
    }, [map, cancelPendingZoom]);

    return (
        <div data-layer-fit className={`${styles.scaleContainerMobile} ${dragging ? styles.dragging : ''}`}>
            <div
                className={styles.scalerWrapperMobile}
                ref={wrapRef}
                onTouchStart={onTouchStart}
                onTouchMove={onTouchMove}
                onTouchEnd={onTouchEnd}
                onTouchCancel={onTouchEnd}
            >
                <div className={styles.scalerMobile} ref={scalerRef} />
            </div>
        </div>
    );
};

export default React.memo(ScaleMobile);
