import React, {
    useState,
    useEffect,
    useRef,
    useCallback,
} from 'react';
import styles from '@/pages/scale/scale.module.scss';
import type L from 'leaflet';
import type { ZoomMap } from '@/pages/scale/scale';
import { useAppPictureInPicture } from '@/platform/pictureInPicture';
import PopoverTooltip from '@/component/popover/popover';
import { useTranslateUI } from '@/locale';

const calculateScale = (current: number, min: number, max: number) =>
    max > min ? Math.max(0, Math.min(1, (current - min) / (max - min))) : 0;

const zoomLimits = (zoom: number, min: number, max: number) => ({
    atMin: zoom <= min,
    atMax: zoom >= max,
});

const ScaleDesktop = ({ map, pipMap }: { map: ZoomMap; pipMap?: L.Map }) => {
    const tUI = useTranslateUI();
    const zoomLevelRef = useRef(0);
    const [limits, setLimits] = useState(() => zoomLimits(map.getZoom(), map.getMinZoom(), map.getMaxZoom()));
    const limitsRef = useRef(limits);
    const scalerRef = useRef<HTMLDivElement>(null);
    const scalerWrapperRef = useRef<HTMLDivElement>(null);
    const isZoomingRef = useRef<boolean>(false);
    const targetZoomRef = useRef<number>(null);
    const pictureInPicture = useAppPictureInPicture(pipMap);

    const ZOOM_STEP = 0.5; // +/- step

    const updateScalerUI = useCallback((newScale: number) => {
        const style = scalerRef.current?.style;
        const scale = String(newScale);
        if (style && style.getPropertyValue('--scale') !== scale) {
            style.setProperty('--scale', scale);
        }
    }, []);

    const handleZoomChange = useCallback(
        (newZoom: number) => {
            const min = map.getMinZoom();
            const max = map.getMaxZoom();
            const validZoom = Math.max(min, Math.min(max, newZoom));
            if (targetZoomRef.current === validZoom) return;
            isZoomingRef.current = true;
            targetZoomRef.current = validZoom;
            updateScalerUI(calculateScale(validZoom, min, max));
            map.setZoom(validZoom, { animate: true });
        },
        [map, updateScalerUI],
    );
    const handleZoomStep = useCallback(
        (direction: number) => {
            const step = direction * ZOOM_STEP;
            handleZoomChange(zoomLevelRef.current + step);
        },
        [handleZoomChange],
    );
    const handleProgressClick = useCallback(
        (e: React.MouseEvent<HTMLDivElement, MouseEvent>) => {
            if (!scalerWrapperRef.current) return;
            const rect = scalerWrapperRef.current.getBoundingClientRect();
            const clickY = e.clientY - rect.top;
            const wrapperHeight = rect.height;
            const clickRatio = 1 - clickY / wrapperHeight;
            const min = map.getMinZoom();
            const newZoom = min + clickRatio * (map.getMaxZoom() - min);
            handleZoomChange(newZoom);
        },
        [map, handleZoomChange],
    );
    const handlePictureInPictureToggle = useCallback(() => {
        void pictureInPicture.toggle();
    }, [pictureInPicture]);

    useEffect(() => {
        // Synchronize map zoom events
        const handleZoomStart = () => {
            isZoomingRef.current = true;
        };
        const handleZoomAnim = (e: { zoom?: number }) => {
            if (isZoomingRef.current && 'zoom' in e && typeof e.zoom === 'number') {
                const currentZoom = e.zoom;
                const scale = calculateScale(
                    currentZoom,
                    map.getMinZoom(),
                    map.getMaxZoom(),
                );
                updateScalerUI(scale);
            }
        };
        const handleZoom = () => {
            const currentZoom = map.getZoom();
            const min = map.getMinZoom();
            const max = map.getMaxZoom();
            zoomLevelRef.current = currentZoom;
            updateScalerUI(calculateScale(currentZoom, min, max));
            const atMin = currentZoom <= min;
            const atMax = currentZoom >= max;
            if (limitsRef.current.atMin !== atMin || limitsRef.current.atMax !== atMax) {
                const next = { atMin, atMax };
                limitsRef.current = next;
                setLimits(next);
            }
        };
        const handleZoomEnd = () => {
            handleZoom();
            targetZoomRef.current = null;
            isZoomingRef.current = false;
        };
        handleZoomEnd();

        // Listen & Release
        map.on('zoomstart', handleZoomStart);
        map.on('zoomanim', handleZoomAnim);
        map.on('zoomend', handleZoomEnd);
        map.on('zoom', handleZoom);
        map.on('talos:regionSwitched', handleZoomEnd);

        return () => {
            map.off('zoomstart', handleZoomStart);
            map.off('zoomanim', handleZoomAnim);
            map.off('zoomend', handleZoomEnd);
            map.off('zoom', handleZoom);
            map.off('talos:regionSwitched', handleZoomEnd);
        };
    }, [map, updateScalerUI]);
    return (
        <div data-layer-fit className={styles.scaleContainer}>
            <div className={styles.buttonFrame}>
                <button
                    className={`${styles.zoomButton} ${styles.in} ${limits.atMax ? styles.disabled : ''}`}
                    onClick={() => handleZoomStep(1)}
                    disabled={limits.atMax}
                >
                    +
                </button>
            </div>

            <div
                className={styles.scalerWrapper}
                ref={scalerWrapperRef}
                onClick={handleProgressClick}
            >
                <div className={styles.scaler} ref={scalerRef} />
            </div>

            <div className={styles.buttonFrame}>
                <button
                    className={`${styles.zoomButton} ${styles.out} ${limits.atMin ? styles.disabled : ''}`}
                    onClick={() => handleZoomStep(-1)}
                    disabled={limits.atMin}
                >
                    -
                </button>
            </div>

            <div className={`${styles.buttonFrame} ${styles.pipFrame}`}>
                <PopoverTooltip
                    content={pictureInPicture.supported
                        ? tUI(pictureInPicture.active ? 'scale.pip.exitMode' : 'scale.pip.enterMode')
                        : tUI('scale.pip.unsupported')}
                    placement="left"
                    gap={8}
                >
                    <button
                        type="button"
                        className={`${styles.zoomButton} ${styles.pipButton} ${pictureInPicture.active ? styles.active : ''} ${!pictureInPicture.supported ? styles.disabled : ''}`}
                        onClick={handlePictureInPictureToggle}
                        disabled={!pictureInPicture.supported}
                        aria-label={tUI(pictureInPicture.active ? 'scale.pip.exitMode' : 'scale.pip.enterMode')}
                    >
                        PiP
                    </button>
                </PopoverTooltip>
            </div>
        </div>
    );
};

export default React.memo(ScaleDesktop);
