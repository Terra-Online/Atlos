import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { boxInFrustum, type OverlayFrame, type Viewer } from '@endfield/noclip-viewer/host';
import type { Point } from '@endfield/noclip-format/oem';
import { getItemIconUrl } from '@/services/assets/resource';
import { createLineLayer } from '../line-layer';
import { guideGeometry, loadGuide, type Guide } from './scene';
import shader from './guide.wgsl?raw';
import styles from './guides.module.scss';

const rgb = (color: string) => color.split(/\s+/).map(Number);
const colors = {
    aurylene: rgb(styles.aurylene),
    butterfly: rgb(styles.butterfly),
    relation: rgb(styles.relation),
    unlock: rgb(styles.unlock),
};

function attach(viewer: Viewer, point: Point, guide: Guide) {
    const { origin, min, max, vertices, duration, loop } = guideGeometry(guide, colors);
    const settings = new Float32Array(32);
    settings.set(rgb(styles.highlight), 28);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let layer: ReturnType<typeof createLineLayer> | undefined;
    let elapsed = 0;
    let previous: number | undefined;
    const planes: ReturnType<typeof viewer.camera.frustumPlanes> = [];
    let disposed = false;
    let visible = false;
    function encode(frame: OverlayFrame) {
        const { camera } = viewer;
        const { width, height, jitter, time } = frame;
        visible = viewer.level === point.level && viewer.scene?.pkg.manifest.scene.id === point.scene
            && boxInFrustum(camera.frustumPlanes(width / height, planes), min, max, camera.position);
        if (!visible) {
            if (animated) queueMicrotask(subscribe);
            previous = undefined;
            return;
        }
        if (!layer) {
            layer = createLineLayer(frame.device, frame.format, 'Point guide', shader, vertices.length / 20, settings.byteLength);
            layer.upload(vertices);
        }
        const motion = viewer.options.animate && !reduced.matches;
        const advance = Math.min(100, Math.max(0, (time - (previous ?? time)) * 1000));
        previous = time;
        if (motion) elapsed += advance;
        camera.writeViewProjection(width / height, settings);
        for (let i = 0; i < 3; ++i) settings[16 + i] = origin[i] - camera.position[i];
        settings[19] = elapsed;
        settings.set([width, height, width / innerWidth, camera.near], 20);
        settings.set([jitter[0] / 2, -jitter[1] / 2, Number(motion), camera.pixelFactor(innerHeight)], 24);
        layer.encode(frame, settings);
        // Camera movement wakes an off-screen guide. Do not keep a still view awake
        // once the reveal ends, or modify the overlay set mid-iteration.
        if (animated !== shouldAnimate()) queueMicrotask(subscribe);
    }
    const shouldAnimate = () => visible && !reduced.matches && (loop || elapsed < duration);
    let animated = false;
    let remove: (() => void) | undefined;
    function subscribe() {
        if (disposed) return;
        animated = shouldAnimate();
        remove?.();
        remove = viewer.addOverlay(encode, { animated });
    }
    subscribe();
    reduced.addEventListener('change', subscribe);
    return () => {
        disposed = true;
        reduced.removeEventListener('change', subscribe);
        remove?.();
        layer?.destroy();
    };
}

function KeyMarkers({ viewer, nodes }: { viewer: Viewer; nodes: Guide['nodes'] }) {
    const root = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const update = () => {
            if (!root.current) return;
            const camera = viewer.camera;
            const [x, y, z] = camera.position;
            nodes.forEach(({ point: p }, index) => {
                const element = root.current?.children[index];
                if (!(element instanceof HTMLImageElement)) return;
                const uv = camera.projectDirection([p[0] - x, p[1] - y, p[2] - z], innerWidth / innerHeight);
                element.hidden = !uv;
                if (!uv) return;
                element.style.left = uv[0] * 100 + '%';
                element.style.top = uv[1] * 100 + '%';
            });
        };
        const stop = viewer.subscribeCamera(update);
        window.addEventListener('resize', update);
        update();
        return () => {
            stop();
            window.removeEventListener('resize', update);
        };
    }, [viewer, nodes]);
    return (
        <div ref={root} className={styles.keys} aria-hidden>
            {nodes.map(({ point }) => (
                <img key={point.join(',')} alt='' draggable={false}
                    src={getItemIconUrl('unlock_bubble')}
                    onError={(event) => { event.currentTarget.style.display = 'none'; }} />
            ))}
        </div>
    );
}

/** Mounted with a fresh key per selected point. A late table must not attach to its successor. */
export default function PointGuide({ viewer, point }: { viewer: Viewer; point: Point }) {
    const [guide, setGuide] = useState<Guide | null>(null);
    useEffect(() => {
        let stale = false;
        void loadGuide(point.level, point.id).then((scene) => {
            if (!stale) setGuide(scene);
        }).catch((error) => {
            if (!stale) console.warn('Could not load point annotations', error);
        });
        return () => { stale = true; };
    }, [point.level, point.id]);
    useLayoutEffect(() => {
        if (guide) return attach(viewer, point, guide);
    }, [guide, viewer, point]);
    if (!guide || guide.nodes[0]?.role !== 'unlock') return null;
    return <KeyMarkers viewer={viewer} nodes={guide.nodes} />;
}
