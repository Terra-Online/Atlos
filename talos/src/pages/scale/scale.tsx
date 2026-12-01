import { useDevice } from '@/platform/device';
import type L from 'leaflet';
import ScaleDesktop from '@/pages/scale/scale.desktop';
import ScaleMobile from '@/pages/scale/scale.mobile';

export type ZoomMap = Pick<L.Map, 'getZoom' | 'getMinZoom' | 'getMaxZoom' | 'options'> & {
    setZoom: (zoom: number, options?: L.ZoomPanOptions) => void;
    zoomIn: (delta: number) => void;
    zoomOut: (delta: number) => void;
    on: (event: string, listener: (event: { type: string; zoom?: number }) => void) => void;
    off: (event: string, listener: (event: { type: string; zoom?: number }) => void) => void;
    dragging: { enabled: () => boolean; enable: () => void; disable: () => void };
};

const Scale = ({ map, zoom = map, mobile }: { map?: L.Map; zoom?: ZoomMap; mobile?: boolean }) => {
    const { isMobile } = useDevice();
    if (!zoom) return null;
    return (mobile ?? isMobile) ? <ScaleMobile map={zoom} /> : <ScaleDesktop map={zoom} pipMap={map} />;
};

export default Scale;
