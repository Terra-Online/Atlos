import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import classNames from 'classnames';
import IconButton from '@/component/button/IconButton';
import switchStyles from '@/component/regionSwitch/regionSwitch.module.scss';
import SegmentedControl from '@/component/segmentedControl/SegmentedControl';
import { useSwitchMenu } from '@/component/regionSwitch/useSwitchMenu';
import { OEM_AUTH_DISMISS_EVENT, openOemAuthModal } from '@/component/shared/account/authEvents';
import { useLocale, useTranslateUI } from '@/locale';
import { usePresence } from '@/lib/dom/usePresence';
import { heatmapDocsLink } from '@/lib/i18n/docsLink';
import { getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import {
    captureBindingProjection, getEFBindingStatus, getHeatmapPreference, isEFSessionError, isHeatmapPreference, subscribeBindingChanges,
} from '@/services/endfield';
import { heatmapWindows } from '@/services/heatmap/client';
import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import {
    getCachedHeatmapPreference, getHeatmapSave, setCachedHeatmapPreference, subscribeHeatmapPreference,
} from '@/pages/locator/heatmapSaves';
import { useRequestOwner } from '@/pages/locator/useRequestOwner';
import type { useHeatmap } from './useHeatmap';
import styles from './HeatmapControls.module.scss';

type Props = {
    enabled: boolean;
    visible: boolean;
    mobile?: boolean;
    onToggle: (value: boolean) => void;
    heatmap: ReturnType<typeof useHeatmap>;
};

function useContribution(open: boolean) {
    const uid = useAuthStore((state) => state.sessionUser?.uid);
    const sessionVersion = useAuthStore((state) => state.sessionVersion);
    const captureOwner = useRequestOwner('owner');
    const pendingAfterLogin = useRef<number | null>(null);
    const [busyOwner, setBusyOwner] = useState<typeof captureOwner>();
    const bound = useSyncExternalStore(subscribeBindingChanges, () => {
        const cached = getCachedBinding(uid);
        return cached.hit ? Boolean(cached.value?.bound) : undefined;
    });
    const preference = useSyncExternalStore(subscribeHeatmapPreference, () => getCachedHeatmapPreference(uid));
    const unconfirmedOptOut = useSyncExternalStore(subscribeHeatmapPreference, () => Boolean(uid && getHeatmapSave(uid)?.enabled === false));
    const joined = Boolean(uid && bound && !unconfirmedOptOut && preference?.enabled === true);

    useEffect(() => {
        if (!open || !uid) return;
        const controller = new AbortController();
        const current = captureOwner();
        const valid = () => current() && !controller.signal.aborted;
        if (bound === undefined) {
            const projected = captureBindingProjection(uid);
            void getEFBindingStatus().then(({ binding }) => {
                if (valid() && projected()) setCachedBinding(uid, binding);
            }).catch(() => {});
        } else if (bound && !preference) {
            void getHeatmapPreference(uid, controller.signal).then((value) => {
                if (valid() && isHeatmapPreference(value)) setCachedHeatmapPreference(uid, value);
            }).catch(() => {});
        }
        return () => controller.abort();
    }, [open, uid, captureOwner, bound, preference]);

    const openContributionTarget = useCallback(async () => {
        if (!uid) {
            pendingAfterLogin.current = sessionVersion;
            openOemAuthModal('login');
            return;
        }
        const current = captureOwner();
        setBusyOwner(() => captureOwner);
        let binding = getCachedBinding(uid);
        try {
            if (!binding.hit) {
                const projected = captureBindingProjection(uid);
                const status = await getEFBindingStatus();
                if (!current()) return;
                if (projected()) setCachedBinding(uid, status.binding);
                binding = getCachedBinding(uid);
                if (!binding.hit) return;
            }
            if (!binding.value?.bound) {
                useLocatorStore.getState().reqBind();
                return;
            }
            if (getHeatmapSave(uid)?.enabled !== false) {
                const value = getCachedHeatmapPreference(uid) ?? await getHeatmapPreference(uid);
                if (!current()) return;
                if (isHeatmapPreference(value)) setCachedHeatmapPreference(uid, value);
                if (getHeatmapSave(uid)?.enabled !== false && getCachedHeatmapPreference(uid)?.enabled) return;
            }
            useLocatorStore.getState().reqConfig();
        } catch (error) {
            if (!current()) return;
            if (isEFSessionError(error)) {
                pendingAfterLogin.current = sessionVersion;
                openOemAuthModal('login');
            } else if (binding.value?.bound) useLocatorStore.getState().reqConfig();
            else useLocatorStore.getState().reqBind();
        } finally {
            if (current()) setBusyOwner(undefined);
        }
    }, [uid, sessionVersion, captureOwner]);

    useEffect(() => {
        const dismiss = () => { pendingAfterLogin.current = null; };
        window.addEventListener(OEM_AUTH_DISMISS_EVENT, dismiss);
        return () => window.removeEventListener(OEM_AUTH_DISMISS_EVENT, dismiss);
    }, []);

    useEffect(() => {
        if (uid && pendingAfterLogin.current !== null && pendingAfterLogin.current !== sessionVersion) {
            pendingAfterLogin.current = null;
            void openContributionTarget();
        }
    }, [uid, sessionVersion, openContributionTarget]);

    return { joined, busy: busyOwner === captureOwner, openContributionTarget };
}

export default function HeatmapControls({ enabled, visible, mobile, onToggle, heatmap }: Props) {
    const t = useTranslateUI();
    const locale = useLocale();
    const id = useId();
    const lastPointerType = useRef('');
    const panelRef = useRef<HTMLDivElement>(null);
    const menu = useSwitchMenu(visible);
    const open = visible && menu.activeKey === 'heatmap';
    const panel = usePresence({ open, exitDuration: 200 });
    const { joined, busy, openContributionTarget } = useContribution(open);
    const { period, setPeriod } = heatmap;
    const title = t('heatmap.title');

    useLayoutEffect(() => {
        const element = panelRef.current;
        if (!panel.present || !element) return;
        const update = () => {
            element.style.translate = 'none';
            const top = parseFloat(getComputedStyle(element).getPropertyValue('--region-menu-top')) || 8;
            const rect = element.getBoundingClientRect();
            const shift = Math.max(top - rect.top, Math.min(0, innerHeight - 8 - rect.bottom));
            element.style.translate = `0 ${shift}px`;
        };
        update();
        window.addEventListener('resize', update);
        return () => window.removeEventListener('resize', update);
    }, [panel.present, mobile]);

    const handleJoinContribution = () => {
        menu.open(null);
        void openContributionTarget();
    };

    return (
        <div ref={menu.ref} className={classNames(switchStyles.regswitch, mobile && switchStyles.mobile)} data-heatmap-control>
            <div className={classNames(switchStyles.regItem, enabled && switchStyles.selected)} {...menu.getItemProps('heatmap')}>
                <IconButton className={switchStyles.mainAction} label={title}
                    pressed={enabled} aria-expanded={open} aria-controls={open ? id : undefined}
                    onPointerDown={(event) => { lastPointerType.current = event.pointerType; }}
                    onClick={() => {
                        const next = !enabled;
                        onToggle(next);
                        if (lastPointerType.current === 'touch') menu.open(next ? 'heatmap' : null);
                        lastPointerType.current = '';
                    }}>
                    <span className={switchStyles.icon} aria-hidden="true">
                        <svg viewBox="0 0 24 24">
                            <path d="M2 2h6v6H2zm14 0h6v6h-6zM2 16h6v6H2z" opacity=".4" />
                            <path d="M9 2h6v6H9zM2 9h6v6H2zm14 7h6v6h-6z" opacity=".7" />
                            <path d="M9 9h6v6H9zm7 0h6v6h-6zm-7 7h6v6H9z" />
                        </svg>
                    </span>
                </IconButton>
                {panel.present && (
                    <div
                        ref={panelRef}
                        className={classNames(switchStyles.subregionSwitchContainer, styles.panelContainer)}
                        data-state={panel.phase}
                        data-heatmap-panel
                        inert={!open}
                        aria-hidden={!open}
                        onClick={(event) => event.stopPropagation()}
                    >
                        <section id={id} aria-label={title} className={classNames(switchStyles.subregionSwitch, styles.panel)}>
                            <SegmentedControl aria-label={t('heatmap.timeRange')} value={period} onChange={(value) => {
                                setPeriod(value);
                                if (!enabled) onToggle(true);
                            }} options={heatmapWindows.map((value) => ({ value, label: t(`heatmap.${value}`) }))} />
                            <div className={styles.links}>
                                <a className={styles.link} href={heatmapDocsLink(locale)} target="_blank" rel="noopener noreferrer">
                                    {t('heatmap.about')}
                                </a>
                                <button type="button" className={styles.link} disabled={joined || busy}
                                    aria-busy={busy || undefined} onClick={handleJoinContribution}>
                                    {t('heatmap.joinContribution')}
                                </button>
                            </div>
                        </section>
                    </div>
                )}
            </div>
        </div>
    );
}
