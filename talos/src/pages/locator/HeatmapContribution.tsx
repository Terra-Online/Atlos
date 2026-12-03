import { useEffect, useRef, useState } from 'react';
import { Trigger } from '@/component/trigger/trigger';
import { useTranslateUI } from '@/locale';
import { EFBackendError, getHeatmapPreference, isHeatmapPreference, setHeatmapPreference, type HeatmapPreference } from '@/services/endfield';
import { useRequestOwner } from './useRequestOwner';
import styles from './Locator.module.scss';

export function HeatmapContribution() {
    const t = useTranslateUI();
    const captureOwner = useRequestOwner('owner');
    const request = useRef<object>(null);
    const [preference, setPreference] = useState<HeatmapPreference>();
    const [busy, setBusy] = useState(true);
    const [notice, setNotice] = useState('');
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        const owner = captureOwner();
        request.current = controller;
        const current = () => request.current === controller && owner();
        setNotice('');
        setPreference(undefined);
        setBusy(true);
        void getHeatmapPreference(controller.signal).then((value) => {
            if (!isHeatmapPreference(value)) throw new Error('Invalid heatmap preference');
            if (current()) setPreference(value);
        }).catch(() => {
            if (current()) setNotice('heatmap.preferenceError');
        }).finally(() => {
            if (current()) {
                request.current = null;
                setBusy(false);
            }
        });
        return () => {
            controller.abort();
            request.current = null;
        };
    }, [attempt, captureOwner]);

    const update = async (enabled: boolean) => {
        if (!preference || request.current) return;
        const write = {};
        const owner = captureOwner();
        request.current = write;
        const current = () => request.current === write && owner();
        setBusy(true);
        setNotice('');
        try {
            const value = await setHeatmapPreference(enabled, preference.revision);
            if (!isHeatmapPreference(value)) throw new Error('Invalid heatmap preference');
            if (current()) setPreference(value);
        } catch (error) {
            if (!current()) return;
            if (error instanceof EFBackendError && error.code === 'HEATMAP_PREFERENCE_CONFLICT' && isHeatmapPreference(error.details)) {
                setPreference(error.details);
                if (error.details.enabled !== enabled) setNotice('heatmap.preferenceChanged');
            } else {
                setNotice('heatmap.saveError');
            }
        } finally {
            if (current()) {
                request.current = null;
                setBusy(false);
            }
        }
    };

    return <div aria-busy={busy}>
        <Trigger isActive={preference?.enabled} onToggle={(enabled) => { void update(enabled); }}
            disabled={busy || !preference} label={t('heatmap.contribute')} className={styles.featureTrigger} />
        <div className={styles.heatmapPreferenceStatus} role="status">
            {busy ? t('common.loading') : notice && t(notice)}
            {notice && notice !== 'heatmap.preferenceChanged' && <button type="button" onClick={() => setAttempt((value) => value + 1)}>
                {t('common.reload')}
            </button>}
        </div>
    </div>;
}
