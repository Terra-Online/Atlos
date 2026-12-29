import type L from 'leaflet';

export interface IMapView {
    lat: number;
    lng: number;
    zoom: number;
}

export type ZoomMap = Pick<L.Map, 'getZoom' | 'getMinZoom' | 'getMaxZoom' | 'options'> & {
    setZoom: (zoom: number, options?: L.ZoomPanOptions) => void;
    zoomIn: (delta: number) => void;
    zoomOut: (delta: number) => void;
    on: (event: string, listener: (event: { type: string; zoom?: number }) => void) => void;
    off: (event: string, listener: (event: { type: string; zoom?: number }) => void) => void;
    dragging: { enabled: () => boolean; enable: () => void; disable: () => void };
};
