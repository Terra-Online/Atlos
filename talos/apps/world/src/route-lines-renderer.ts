import type { OverlayFrame, Viewer } from '@endfield/noclip-viewer/host';
import type { Segment } from '@opendfieldmap/ganglia';
import shader from './route-lines.wgsl?raw';
import { createLineLayer } from './line-layer';
import {
    DASH_PERIOD,
    WIRE_PERIOD,
    projectLines,
    routeStyle,
    softenLines,
} from './route-lines';

/** Own the route's GPU resources for one viewer. Dispose after unregistering its overlay. */
export function createRouteLines(
    device: GPUDevice,
    format: GPUTextureFormat,
    segments: Segment[],
    style: { color?: number[]; halfWidth: number; hideOccluded?: boolean } = {
        halfWidth: 3.5,
    },
) {
    if (!style.color) segments = softenLines(segments);
    const count = segments.reduce(
        (sum, segment) => sum + segment.points.length - 1,
        0,
    );
    const layer = createLineLayer(device, format, 'Route emissive cable', shader, count, 64);
    return {
        encode(frame: OverlayFrame, camera: Viewer['camera']) {
            const ratio = frame.width / innerWidth;
            const projected = projectLines(
                segments,
                camera,
                frame.width,
                frame.height,
                ratio,
                (segment) => style.color ?? routeStyle(segment).color,
                true,
            );
            if (!projected.length) return;
            layer.upload(projected);
            layer.encode(
                frame,
                new Float32Array([
                    frame.width,
                    frame.height,
                    ratio,
                    camera.near,
                    frame.jitter[0] * 0.5,
                    -frame.jitter[1] * 0.5,
                    0.15,
                    DASH_PERIOD,
                    Number(Boolean(style.hideOccluded)),
                    0,
                    0,
                    style.halfWidth,
                    frame.time,
                    WIRE_PERIOD,
                    ((frame.height / ratio / (2 * Math.tan(camera.fovY / 2))) *
                        0.045) /
                        3.5,
                    0,
                ]),
            );
        },
        destroy: layer.destroy,
    };
}
