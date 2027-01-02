import type { Point } from '@atlos/world-format/oem';

import { useLayoutEffect, useRef } from 'react';

import type { Viewer } from '@atlos/world-viewer/host';

/** positions the target each camera frame without re-rendering the preview's condition panel */
export const TargetMarker = ({
    viewer,
    point,
}: {
    viewer: Viewer;
    point: Point;
}) => {
    const root = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const update = () => {
            const marker = root.current;
            if (!marker) {
                return;
            }
            const camera = viewer.camera;
            const [px, py, pz] = point.position;
            const [cx, cy, cz] = camera.position;
            const projected = camera.projectDirection(
                [px - cx, py - cy, pz - cz],
                window.innerWidth / window.innerHeight,
            );
            const x = projected ? projected[0] * 100 : 50;
            const y = projected ? projected[1] * 100 : 95;
            marker.style.left = `${Math.min(97, Math.max(3, x))}%`;
            marker.style.top = `${Math.min(95, Math.max(5, y))}%`;
        };
        const stop = viewer.subscribeCamera(update);
        window.addEventListener('resize', update);
        update();
        return () => {
            stop();
            window.removeEventListener('resize', update);
        };
    }, [viewer, point]);
    return (
        <div
            ref={root}
            className='oem-target'
            aria-label={`Target ${point.id}`}
        >
            <span>◇</span>
        </div>
    );
};
