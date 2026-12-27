import React, { useEffect, useRef } from 'react';
import 'leaflet/dist/leaflet.css';
import styles from '@/pages/map/Map.module.scss';
import { useMap } from '@/pages/map/useMap';
import { useMapMultiSelect } from '@/services/map/selection/useMapMultiSelect';
import type L from 'leaflet';
import { useLabel } from '@/pages/map/useLabel';
import { useLink } from '@/pages/map/useLink';
import { UsePreview } from '@/pages/map/usePreview';
import { DEFAULT_REGION, REGION_DICT } from '@/data/map';
import { isMapOverdragged } from '@/services/map/core/mapOverdrag';
import { useBehaviorOverlay } from '@/pages/map/behaviorOverlay/useBehaviorOverlay';
import MapContextMenu from '@/pages/map/MapContextMenu';
import SupplementTooltip from '@/pages/map/behaviorOverlay/SupplementTooltip';
import { useMapSupplements } from '@/pages/map/behaviorOverlay/useMapSupplements';
import { usePlanarHeatmap, type PlanarHeatmap } from '@/pages/map/usePlanarHeatmap';

interface MapProps {
    onMapReady?: (mapInstance: L.Map) => void;
    heatmap?: PlanarHeatmap;
}

const Map: React.FC<MapProps> = ({ onMapReady, heatmap }) => {
    const mapElementRef = useRef<HTMLDivElement>(null);
    const { map, currentRegion } = useMap(mapElementRef);

    const isOverdragRef = useRef(false);
    const rafIdRef = useRef<number | null>(null);

    useEffect(() => {
        if (map && onMapReady) {
            onMapReady(map);
        }
    }, [map, onMapReady]);

    const coordZoom =
        (currentRegion ? REGION_DICT[currentRegion]?.coordZoom : undefined) ??
        REGION_DICT[DEFAULT_REGION].coordZoom;
    useMapMultiSelect(map ?? undefined);
    useLabel(map, currentRegion, coordZoom);
    const { linkTooltipElement } = useLink(map, currentRegion, coordZoom);
    const { PreviewElement } = UsePreview(map);
    useBehaviorOverlay(map);
    usePlanarHeatmap(map, currentRegion, heatmap);
    const supplementHover = useMapSupplements(map);

    useEffect(() => {
        if (!map) return;
        const mapElement = mapElementRef.current;

        const setOverdrag = (over: boolean) => {
            if (over === isOverdragRef.current) return;
            isOverdragRef.current = over;
            mapElement?.classList.toggle(styles.overdrag, over);
        };

        const update = () => {
            rafIdRef.current = null;
            setOverdrag(isMapOverdragged(map));
        };

        const onDrag = () => {
            if (rafIdRef.current !== null) return;
            rafIdRef.current = requestAnimationFrame(update);
        };

        const clear = () => {
            if (rafIdRef.current !== null) {
                cancelAnimationFrame(rafIdRef.current);
                rafIdRef.current = null;
            }
            setOverdrag(false);
        };
        const beginZoom = () => {
            clear();
            mapElement?.classList.add(styles.zooming);
        };
        const endZoom = () => mapElement?.classList.remove(styles.zooming);

        map.on('drag', onDrag);
        map.on('move', onDrag);
        map.on('dragend', clear);
        map.on('zoomstart', beginZoom);
        map.on('zoomend moveend', endZoom);
        map.on('movestart', clear);
        map.on('moveend', clear);

        return () => {
            map.off('drag', onDrag);
            map.off('move', onDrag);
            map.off('dragend', clear);
            map.off('zoomstart', beginZoom);
            map.off('zoomend moveend', endZoom);
            map.off('movestart', clear);
            map.off('moveend', clear);
            if (rafIdRef.current !== null) {
                cancelAnimationFrame(rafIdRef.current);
                rafIdRef.current = null;
            }
            isOverdragRef.current = false;
            mapElement?.classList.remove(styles.overdrag, styles.zooming);
        };
    }, [map]);

    return (
        <>
            <div
                ref={mapElementRef}
                className={styles.mapContainer}
                id='map'
            ></div>
            {linkTooltipElement}
            {PreviewElement}
            <SupplementTooltip point={supplementHover} />
            {map && <MapContextMenu map={map} />}
        </>
    );
};

export default Map;
