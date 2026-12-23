import L from 'leaflet';
import { withTileVersion } from '@/services/assets/resource';
import {
    hasTileInCoverage,
    type RegionTileCoverage,
} from '@/services/map/tileCoverage';

interface TileLevel {
    el: HTMLElement;
    origin: L.Point;
    zoom: number;
}

interface ContinuousPixelMap extends L.Map {
    _getNewPixelOrigin(center: L.LatLng, zoom: number): L.Point;
}

interface GridLayerInternals {
    _isValidTile(this: L.GridLayer, coords: L.Coords): boolean;
}

interface MoveEvent extends L.LeafletEvent {
    pinch?: boolean;
    flyTo?: boolean;
}

const isLeafletValidTile = (layer: L.GridLayer, coords: L.Coords) => {
    // Leaflet does not expose this method in its public typings, but calls it
    // before creating a tile element and therefore before starting a request.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const validator = (L.GridLayer.prototype as unknown as GridLayerInternals)
        ._isValidTile;
    return validator.call(layer, coords);
};

/**
 * Leaflet rounds GridLayer translations to whole pixels. That is useful for
 * static maps, but the rounding becomes visible as random subpixel jumps when
 * the map zoom is driven continuously.
 */
export class SmoothTileLayer extends L.TileLayer {
    protected readonly coverage: RegionTileCoverage;
    private readonly suffix: string;

    constructor(
        urlTemplate: string,
        options: L.TileLayerOptions,
        coverage: RegionTileCoverage,
        suffix = '',
    ) {
        super(urlTemplate, options);
        this.coverage = coverage;
        this.suffix = suffix;

        if (L.Browser.any3d) {
            this.on('tileloadstart', ({ tile }) => {
                // Leaflet has stored the position, but the tile is still in a fragment.
                // Use 2D positioning to avoid seams while the level scales in 3D.
                const { x, y } = L.DomUtil.getPosition(tile);
                tile.style.transform = `translate(${x}px, ${y}px)`;
            });
        }
    }

    override getEvents() {
        const events = super.getEvents!();
        if (!events.move) return events;

        let continuousZoom = false;
        let panEvent: MoveEvent;
        const updateOnPan = L.Util.throttle(() => {
            // A queued pan update can run after a continuous zoom has started.
            if (!continuousZoom) events.moveend.call(this, panEvent);
        }, this.options.updateInterval ?? 0, this);

        events.move = (event: MoveEvent) => {
            // GridLayer's zoom listener still loads each new tile level.
            continuousZoom = !!(event.pinch || event.flyTo);
            if (!continuousZoom) {
                panEvent = event;
                updateOnPan();
            }
        };
        return events;
    }

    override getTileUrl(coords: L.Coords): string {
        return withTileVersion(super.getTileUrl(coords));
    }

    override createTile(coords: L.Coords, done: L.DoneCallback): HTMLImageElement {
        // Leaflet owns viewport admission, cancellation and tile disposal.
        const image = super.createTile(coords, done) as HTMLImageElement;
        image.decoding = 'async';
        // GridLayer creates the current view here. Declare that demand before
        // Chrome's later layout-based priority boost; speculative tiles stay low.
        image.fetchPriority = 'high';
        return image;
    }

    _isValidTile(coords: L.Coords): boolean {
        return (
            isLeafletValidTile(this, coords) &&
            hasTileInCoverage(
                this.coverage,
                coords.z,
                coords.x,
                coords.y,
                this.suffix,
            )
        );
    }

    _setZoomTransform(level: TileLevel, center: L.LatLng, zoom: number) {
        const map = (this as unknown as { _map?: ContinuousPixelMap })._map;
        if (!map) return;

        const scale = map.getZoomScale(zoom, level.zoom);
        const translate = level.origin
            .multiplyBy(scale)
            .subtract(map._getNewPixelOrigin(center, zoom));

        if (L.Browser.any3d) {
            L.DomUtil.setTransform(level.el, translate, scale);
        } else {
            L.DomUtil.setPosition(level.el, translate);
        }
    }
}
