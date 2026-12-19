import { useCallback, useSyncExternalStore } from 'react';
import { useViewerState, type Viewer } from '@endfield/noclip-viewer/host';
import { Shortcut, type KeyChip } from '@/component/shortcut';
import styles from './camera-bar.module.scss';

type Control = {
    label: string;
    keys: KeyChip[];
};

const CONTROLS: Control[] = [
    { label: 'look', keys: [{ label: '', type: 'left-click' }] },
    {
        label: 'move',
        keys: [{ label: 'W' }, { label: 'A' }, { label: 'S' }, { label: 'D' }],
    },
    { label: 'up', keys: [{ label: 'E' }, { label: 'R' }] },
    {
        label: 'down',
        keys: [{ label: 'Q' }, { label: 'F' }, { label: 'Shift', size: '2u' }],
    },
    { label: 'boost', keys: [{ label: '', type: 'right-click' }] },
    {
        label: 'slow',
        keys: [
            { label: 'Tab', size: '2u' },
            { label: 'Alt', size: '2u' },
        ],
    },
    { label: 'zoom', keys: [{ label: '', type: 'wheel' }] },
    {
        label: 'speed',
        keys: [
            { label: 'Ctrl', size: '2u' },
            { label: '', type: 'wheel' },
        ],
    },
    { label: 'release', keys: [{ label: 'Esc', size: '2u' }] },
];

// Telemetry changes throughout a flight. Keep the shortcut tree stable.
const shortcuts = (
    <div className={styles.controls}>
        {CONTROLS.map(({ label, keys }) => (
            <span key={label} className={styles.control}>
                <Shortcut keys={keys} scale={0.75} />
                <span>{label}</span>
            </span>
        ))}
    </div>
);

const degrees = (radians: number): string =>
    `${Math.round((radians * 180) / Math.PI)}°`;

export function CameraBar({ viewer }: { viewer: Viewer }) {
    const subscribe = useCallback(
        (listener: () => void) => viewer.subscribe('stats', listener),
        [viewer],
    );
    useSyncExternalStore(subscribe, () => viewer.statsRevision);
    useViewerState(viewer);
    const stats = viewer.stats;
    const busy = Boolean(
        stats.queued ||
            stats.requestsInFlight ||
            stats.decoding ||
            stats.uploading,
    );
    const { position, yaw, pitch, speed } = stats.camera;
    const [x, y, z] = position.map((v) => v.toFixed(1));
    return (
        <section
            className={styles.bar}
            aria-label='camera'
            aria-busy={busy}
            data-mesh-instances={stats.meshInstances}
            data-textured-draws={stats.texturedDraws}
            data-failed={stats.failed}
        >
            <div className={styles.telemetry}>
                <span className={styles.group}>
                    <span className={styles.muted}>unity</span>
                    <span>x {x}</span>
                    <span>y {y}</span>
                    <span>z {z}</span>
                </span>
                <span className={styles.group}>
                    <span className={styles.muted}>yaw</span>
                    <span>{degrees(yaw)}</span>
                </span>
                <span className={styles.group}>
                    <span className={styles.muted}>pitch</span>
                    <span>{degrees(pitch)}</span>
                </span>
                <span className={styles.group}>
                    <span className={styles.muted}>speed</span>
                    <span>{speed.toFixed(0)} m/s</span>
                </span>
                <span className={styles.group}>
                    <span className={styles.muted}>lens</span>
                    <span>{viewer.camera.focalLength.toFixed(0)} mm</span>
                </span>
                <span className={styles.group}>
                    <span className={styles.muted}>aperture</span>
                    <span>f/{viewer.options.aperture.toFixed(1)}</span>
                </span>
                {!viewer.options.depthOfField && (
                    <span className={styles.muted}>DoF off</span>
                )}
            </div>
            {shortcuts}
        </section>
    );
}
