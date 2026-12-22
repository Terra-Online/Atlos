import {
    memo,
    useCallback,
    useEffect,
    useMemo,
    useState,
    useSyncExternalStore,
} from 'react';
import { useViewerState, type Viewer } from '@endfield/noclip-viewer/host';
import { useRetryImport } from '@/lib/dom/useRetryImport';
import { useLocale, useTranslate, type Lang } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import type { TextRun } from '@/locale/fontShards';
import { CameraShortcuts, type CameraLabels } from './camera-shortcuts';
import { VirtualJoystick } from './virtual-joystick';
import { RollingNumber } from './rolling-number';
import styles from './camera-bar.module.scss';

const degrees = (radians: number): string =>
    String(Math.round((radians * 180) / Math.PI));

// These scripts are outside the shared CN/HK/JP packs. Only request the
// active script's stylesheet and let unicode-range select the font files.
const noto: Partial<Record<Lang, () => Promise<unknown>>> = {
    'ar-SA': () => import('@fontsource-variable/noto-sans-arabic/index.css'),
    'hi-IN': () =>
        import('@fontsource-variable/noto-sans-devanagari/index.css'),
    'ko-KR': () => import('@fontsource-variable/noto-sans-kr/index.css'),
    'th-TH': () => import('@fontsource-variable/noto-sans-thai/index.css'),
};

const loadFeedback = () => import('@/component/shared/feedback/FeedbackModal');

const Feedback = memo(function Feedback({
    viewer,
    title,
    hidden,
}: {
    viewer: Viewer;
    title: string;
    hidden: boolean;
}) {
    const [open, setOpen] = useState(false);
    const Modal = useRetryImport(loadFeedback, open && !hidden)?.default;

    useEffect(() => {
        if (hidden) setOpen(false);
    }, [hidden]);

    useEffect(() => {
        if (!open || !Modal) return;
        viewer.controls.setInputEnabled(false);
        return () => viewer.controls.setInputEnabled(true);
    }, [open, Modal, viewer]);

    return (
        <>
            <button
                type='button'
                className={styles.feedback}
                aria-haspopup='dialog'
                aria-busy={open && !Modal}
                onKeyDown={(event) => {
                    if (event.key === ' ') event.stopPropagation();
                }}
                onClick={() => setOpen(true)}
            >
                {title}
            </button>
            {Modal && <Modal open={open && !hidden} onClose={() => setOpen(false)} />}
        </>
    );
});

export function CameraBar({
    viewer,
    onBar,
    hidden = false,
}: {
    viewer: Viewer;
    onBar: (element: HTMLElement | null) => void;
    hidden?: boolean;
}) {
    const subscribe = useCallback(
        (listener: () => void) => viewer.subscribe('stats', listener),
        [viewer],
    );
    useSyncExternalStore(subscribe, () => viewer.statsRevision);
    useViewerState(viewer);
    const locale = useLocale();
    useEffect(() => {
        void noto[locale]?.().catch((error: unknown) =>
            console.warn('Optional camera font unavailable', error),
        );
    }, [locale]);
    const t = useTranslate();
    const labels = t<CameraLabels | undefined>('ui.world.camera');
    const feedback = t('ui.feedback.title');
    const coarse =
        typeof matchMedia !== 'undefined' &&
        matchMedia('(pointer: coarse)').matches;
    const runs = useMemo<TextRun[]>(
        () =>
            labels
                ? [
                      {
                          faces: ['h', 'm'],
                          localized: 'ui',
                          text: Object.values(labels).join('') + feedback,
                      },
                  ]
                : [],
        [labels, feedback],
    );
    const fonts = useFontRegion(runs);
    const attach = useCallback(
        (element: HTMLElement | null) => {
            fonts(element);
            onBar(element);
        },
        [fonts, onBar],
    );
    const [rolling, setRolling] = useState(true);
    if (!labels) return null;
    const stats = viewer.stats;
    // Leave headroom above 45 FPS. Separate thresholds prevent switching
    // on every sample when a busy scene is close to the frame budget.
    if (rolling && stats.frameMs > 1000 / 48) setRolling(false);
    else if (!rolling && stats.frameMs < 1000 / 53) setRolling(true);
    const reading = (value: string) =>
        rolling ? <RollingNumber value={value} /> : value;
    const { position, yaw, pitch, speed } = stats.camera;
    const busy = Boolean(
        stats.queued ||
            stats.requestsInFlight ||
            stats.decoding ||
            stats.uploading,
    );
    return (
        <>
            <section
                ref={attach}
                hidden={hidden}
                className={styles.bar}
                aria-label={labels.title}
                aria-busy={busy}
                data-mesh-instances={stats.meshInstances}
                data-textured-draws={stats.texturedDraws}
                data-failed={stats.failed}
                data-base-speed={viewer.controls.speed}
            >
                <div className={styles.readings}>
                    <div className={styles.telemetry}>
                        <span className={styles.group}>
                            <span className={styles.muted}>
                                {labels.coordinates}
                            </span>
                            <span className={styles.group}>
                                {['X', 'Y', 'Z'].map((axis, i) => (
                                    <span key={axis} dir='ltr' className={styles.axis}>
                                        {axis} {reading(position[i].toFixed(1))}
                                    </span>
                                ))}
                            </span>
                        </span>
                        <span className={styles.group}>
                            <span className={styles.muted}>{labels.yaw}</span>
                            <span className={styles.heading}>
                                {reading(degrees(yaw))}°
                            </span>
                        </span>
                        <span className={styles.group}>
                            <span className={styles.muted}>{labels.pitch}</span>
                            <span className={styles.pitch}>
                                {reading(degrees(pitch))}°
                            </span>
                        </span>
                        <span className={styles.group}>
                            <span className={styles.muted}>{labels.speed}</span>
                            <span className={styles.speed}>
                                {reading(speed.toFixed(0))} m/s
                            </span>
                        </span>
                        <span className={styles.group}>
                            <span className={styles.muted}>{labels.lens}</span>
                            <span>
                                {reading(viewer.camera.focalLength.toFixed(0))} mm
                            </span>
                        </span>
                        <span className={styles.group}>
                            <span className={styles.muted}>{labels.aperture}</span>
                            <span>
                                f/{reading(viewer.options.aperture.toFixed(1))}
                            </span>
                        </span>
                        {!viewer.options.depthOfField && (
                            <span className={styles.muted}>{labels.dofOff}</span>
                        )}
                    </div>
                    {!coarse && (
                        <CameraShortcuts
                            surface={viewer.controls.element}
                            labels={labels}
                        />
                    )}
                </div>
                <Feedback viewer={viewer} title={feedback} hidden={hidden} />
            </section>
            {coarse && <VirtualJoystick controls={viewer.controls} label={labels.move} />}
        </>
    );
}
