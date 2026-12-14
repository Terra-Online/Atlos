import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Trigger } from '@/component/trigger/trigger';
import { useTranslateUI } from '@/locale';
import { EFBackendError, getHeatmapPreference, isHeatmapPreference, type HeatmapPreference } from '@/services/endfield';
import { useAuthStore } from '@/store/auth';
import { confirmHeatmapSave, getHeatmapSave, setCachedHeatmapPreference, startHeatmapSave, type HeatmapSave } from './heatmapSaves';
import { useRequestOwner } from './useRequestOwner';
import styles from './Locator.module.scss';

type Props = {
    disabled?: boolean;
    onReadyChange?: (ready: boolean) => void;
};

const subscribers = new Set<(uid: string, save: HeatmapSave) => void>();

export function HeatmapContribution({ disabled = false, onReadyChange }: Props) {
    const t = useTranslateUI();
    const uid = useAuthStore((state) => state.sessionUser?.uid);
    const captureOwner = useRequestOwner('owner');
    const request = useRef<object>(null);
    const [loaded, setLoaded] = useState<{ owner: typeof captureOwner; value: HeatmapPreference }>();
    const preference = loaded?.owner === captureOwner ? loaded.value : undefined;
    const [busy, setBusy] = useState(true);
    const [notice, setNotice] = useState('');
    const [attempt, setAttempt] = useState(0);
    const feedback = useRef<HTMLDivElement>(null);
    const revealFeedback = useRef(false);

    // Only follow a save or retry started here. Initial and background reads
    // must leave the user's place in the binding instructions alone.
    useLayoutEffect(() => {
        if (!revealFeedback.current) return;
        feedback.current?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
        if (!busy) revealFeedback.current = false;
    }, [busy, notice]);

    const confirmed = busy || notice ? undefined : preference;
    const readyListener = useRef(onReadyChange);
    useLayoutEffect(() => {
        readyListener.current = onReadyChange;
        onReadyChange?.(Boolean(confirmed));
    }, [onReadyChange, confirmed]);
    useLayoutEffect(() => () => readyListener.current?.(false), []);

    useEffect(() => {
        if (!uid) return;
        const controller = new AbortController();
        const owner = captureOwner();
        request.current = controller;
        const current = () => request.current === controller && owner();
        const reload = (account: string, save: HeatmapSave) => {
            if (account !== uid || request.current === save || !owner()) return;
            request.current = save;
            readyListener.current?.(false);
            setBusy(true);
            setAttempt((value) => value + 1);
        };
        subscribers.add(reload);
        setNotice('');
        setLoaded(undefined);
        setBusy(true);
        const load = async () => {
            const save = getHeatmapSave(uid);
            if (save?.pending) await save.pending.catch(() => undefined);
            if (!current()) return;
            const value = await getHeatmapPreference(uid, controller.signal);
            if (!current()) return;
            if (!isHeatmapPreference(value)) throw new Error('Invalid heatmap preference');
            if (save && !confirmHeatmapSave(uid, save, value)) setNotice('heatmap.preferenceChanged');
            setCachedHeatmapPreference(uid, value);
            setLoaded({ owner: captureOwner, value });
        };
        void load().catch(() => {
            if (current()) setNotice('heatmap.preferenceError');
        }).finally(() => {
            if (current()) {
                request.current = null;
                setBusy(false);
            }
        });
        return () => {
            subscribers.delete(reload);
            controller.abort();
            request.current = null;
        };
    }, [attempt, captureOwner, uid]);

    const retry = () => {
        revealFeedback.current = true;
        setAttempt((value) => value + 1);
    };

    const update = async (enabled: boolean) => {
        const owner = captureOwner();
        if (!uid || disabled || !preference || request.current || !owner() || getHeatmapSave(uid)?.pending) return;
        const { save, pending } = startHeatmapSave(uid, enabled, preference.revision);
        request.current = save;
        revealFeedback.current = true;
        const current = () => request.current === save && owner();
        onReadyChange?.(false);
        setBusy(true);
        setNotice('');
        try {
            subscribers.forEach((reload) => reload(uid, save));
            const value = await pending;
            if (current()) {
                setCachedHeatmapPreference(uid, value);
                setLoaded({ owner: captureOwner, value });
            }
        } catch (error) {
            if (!current()) return;
            if (error instanceof EFBackendError && error.status === 409 && error.code === 'HEATMAP_PREFERENCE_CONFLICT'
                && isHeatmapPreference(error.details)) {
                setCachedHeatmapPreference(uid, error.details);
                setLoaded({ owner: captureOwner, value: error.details });
                if (!confirmHeatmapSave(uid, save, error.details)) setNotice('heatmap.preferenceChanged');
            } else {
                // A lost reply can follow a committed write. Re-read before allowing another change.
                setLoaded(undefined);
                setNotice('heatmap.saveError');
            }
        } finally {
            if (current()) {
                request.current = null;
                setBusy(false);
            }
        }
    };

    const label = t('heatmap.contribute');
    return <div className={styles.heatmapPreference} aria-busy={busy}>
        <div ref={feedback} className={styles.heatmapFeedback}>
            {preference && <Trigger isActive={preference.enabled} onToggle={(enabled) => { void update(enabled); }} disabled={busy || disabled}
                label={label} className={styles.featureTrigger} />}
            <div role="status">
                {!preference && `${label} · `}
                {busy ? t('common.loading') : notice && t(notice)}
                {!preference && !busy && <button type="button" onClick={retry}>
                    {t('common.reload')}
                </button>}
            </div>
        </div>
        <p>{t('heatmap.contributionNote')}</p>
    </div>;
}
