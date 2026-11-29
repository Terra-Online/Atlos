import { EntryButton } from '@/component/button/EntryButton';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import classNames from 'classnames';
import parse from 'html-react-parser';
import Modal from '@/component/modal/modal';
import profileStyles from '@/component/shared/account/profile/profile.module.scss';
import { Trigger } from '@/component/trigger/trigger';
import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import { useLocale, useTranslateUI } from '@/locale';
import { docsLink, linksTpl } from '@/lib/i18n/docsLink';
import {
    unlinkEFBinding,
    type EFBindingSummary,
} from '@/services/endfield';
import {
    readEFTrackerConf,
    saveEFTrackerConf,
    type EFTrackerConf,
    type EFTrackerScope,
} from '@/services/endfield';
import { getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import ConfigIcon from '@/assets/images/UI/config.svg?react';
import { LOCATOR_REMINDER_SCOPE_OPTIONS } from '@/pages/locator/proximityConfig';
import { disableSession } from '@/pages/locator/session';
import styles from '@/pages/locator/Locator.module.scss';
import { useRequestOwner } from './useRequestOwner';
import { isBindingUnauthorized, loadBindingStatus } from './bindingStatus';
import { openOemAuthModal } from '@/component/shared/account/authEvents';

const SCOPES: EFTrackerScope[] = LOCATOR_REMINDER_SCOPE_OPTIONS;

interface LocationConfigProps {
    open: boolean;
    onClose: () => void;
    onChangeBinding: () => void;
    onBindingRemoved?: () => void;
}

const tagFor = (serverName?: string): string => {
    const name = serverName?.toLowerCase() ?? '';
    if (name.includes('europe')) return 'EU/AMER';
    if (name.includes('china')) return 'CN';
    return 'APAC';
};

const readScope = (): EFTrackerScope[] => {
    const scope = readEFTrackerConf()?.scope;
    return scope && scope.length ? scope : ['balanced'];
};

const saveScope = (scope: EFTrackerScope[], binding: EFBindingSummary | null): void => {
    const current = readEFTrackerConf();
    if (current) {
        saveEFTrackerConf({
            ...current,
            scope,
        });
        return;
    }

    if (!binding?.roleId || binding.serverId === undefined) return;

    const next: EFTrackerConf = {
        enabled: false,
        locatorSync: false,
        baseUrl: binding.provider ?? 'skport',
        roleId: binding.roleId,
        serverId: binding.serverId,
        scope,
        trackPoints: true,
        centerOnPosition: true,
    };
    saveEFTrackerConf(next);
};

const readTrackPoints = (): boolean =>
    readEFTrackerConf()?.trackPoints ?? true;

const saveTrackPoints = (trackPoints: boolean, binding: EFBindingSummary | null): void => {
    const current = readEFTrackerConf();
    if (current) {
        saveEFTrackerConf({
            ...current,
            trackPoints,
        });
        return;
    }

    if (!binding?.roleId || binding.serverId === undefined) return;

    const next: EFTrackerConf = {
        enabled: false,
        locatorSync: false,
        baseUrl: binding.provider ?? 'skport',
        roleId: binding.roleId,
        serverId: binding.serverId,
        scope: ['balanced'],
        trackPoints,
        centerOnPosition: true,
    };
    saveEFTrackerConf(next);
};

const readCenterOnPosition = (): boolean =>
    readEFTrackerConf()?.centerOnPosition ?? false;

const saveCenterOnPosition = (centerOnPosition: boolean, binding: EFBindingSummary | null): void => {
    const current = readEFTrackerConf();
    if (current) {
        saveEFTrackerConf({
            ...current,
            centerOnPosition,
        });
        if (centerOnPosition && !current.centerOnPosition && current.enabled) {
            const locator = useLocatorStore.getState();
            if (locator.viewMode === 'detached') locator.setViewMode('tracking');
        }
        return;
    }

    if (!binding?.roleId || binding.serverId === undefined) return;

    const next: EFTrackerConf = {
        enabled: false,
        locatorSync: false,
        baseUrl: binding.provider ?? 'skport',
        roleId: binding.roleId,
        serverId: binding.serverId,
        scope: ['balanced'],
        trackPoints: true,
        centerOnPosition,
    };
    saveEFTrackerConf(next);
};

const LocationConfig: React.FC<LocationConfigProps> = ({
    open,
    onClose,
    onChangeBinding,
    onBindingRemoved,
}) => {
    const t = useTranslateUI();
    const locale = useLocale();
    const sessionUser = useAuthStore((state) => state.sessionUser);
    const captureOwner = useRequestOwner();
    const uid = sessionUser?.uid;
    const cachedBinding = useMemo(() => getCachedBinding(uid), [uid]);
    const [binding, setBinding] = useState<EFBindingSummary | null>(cachedBinding.value);
    const [loading, setLoading] = useState(!cachedBinding.hit);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [scope, setScope] = useState<EFTrackerScope[]>(() => readScope());
    const [trackPoints, setTrackPoints] = useState(() => readTrackPoints());
    const [centerOnPosition, setCenterOnPosition] = useState(() => readCenterOnPosition());
    const errorText = error ?? '';
    const shouldShowError = open && Boolean(errorText);
    const isErrorRemoved = !shouldShowError;

    useEffect(() => {
        if (!open) return undefined;
        if (!sessionUser?.uid) {
            setBinding(null);
            setLoading(true);
            return undefined;
        }
        const isOwnerCurrent = captureOwner();
        const controller = new AbortController();
        const isCurrent = () => !controller.signal.aborted && isOwnerCurrent();
        setBinding(cachedBinding.value);
        setSaving(false);
        setError('');
        setLoading(!cachedBinding.hit);
        setScope(readScope());
        setTrackPoints(readTrackPoints());
        setCenterOnPosition(readCenterOnPosition());
        void loadBindingStatus(controller.signal)
            .then((status) => {
                if (!isCurrent()) return;
                if (sessionUser?.uid) {
                    setCachedBinding(sessionUser.uid, status.binding);
                }
                setBinding(status.binding);
            })
            .then(() => { if (isCurrent()) setLoading(false); })
            .catch((error: unknown) => {
                if (isCurrent() && isBindingUnauthorized(error)) openOemAuthModal('login');
            });
        return () => { controller.abort(); };
    }, [cachedBinding.hit, cachedBinding.value, captureOwner, open, sessionUser?.uid]);

    const toggleScope = useCallback((item: EFTrackerScope) => {
        setScope((current) => {
            const next = current.includes(item)
                ? current.filter((value) => value !== item)
                : [...current, item];
            saveScope(next, binding);
            return next;
        });
    }, [binding]);

    const toggleTrackPoints = useCallback((active: boolean) => {
        setTrackPoints(active);
        saveTrackPoints(active, binding);
    }, [binding]);

    const toggleCenterOnPosition = useCallback((active: boolean) => {
        setCenterOnPosition(active);
        saveCenterOnPosition(active, binding);
    }, [binding]);

    const handleUnlink = useCallback(async () => {
        if (saving) return;
        const isCurrent = captureOwner();
        if (!isCurrent()) return;
        setError('');
        setSaving(true);
        try {
            const result = await unlinkEFBinding();
            if (!isCurrent()) return;
            if (sessionUser?.uid) {
                setCachedBinding(sessionUser.uid, result.binding);
            }
            disableSession();
            onBindingRemoved?.();
            onClose();
        } catch (err) {
            if (!isCurrent()) return;
            setError(err instanceof Error ? err.message : (t('locator.errors.unlinkFailed')));
        } finally {
            if (isCurrent()) setSaving(false);
        }
    }, [captureOwner, onBindingRemoved, onClose, saving, sessionUser?.uid, t]);

    const tag = tagFor(binding?.serverName);
    const server = binding?.serverName
        || (binding?.serverId !== undefined ? `${t('locator.config.server')} ${binding.serverId}` : '-');
    const name = binding?.nickname || binding?.roleId || '-';
    const roleId = binding?.roleId || '-';
    const dataUrl = docsLink(locale, 'dataCollection');
    const featureNote = useMemo(() => (
        linksTpl(t('locator.config.configNote'), { data: dataUrl })
    ), [dataUrl, t]);

    return (
        <Modal
            open={open}
            size="m"
            onClose={onClose}
            title={t('locator.config.title')}
            icon={<ConfigIcon />}
            iconScale={0.8}
        >
            <div className={styles.configPane}>
                <div className={styles.roleCard}>
                    {loading ? (
                        <div className={styles.roleName}>{t('common.loading')}</div>
                    ) : (
                        <>
                            <div className={styles.roleBar}></div>
                            <div className={styles.roleInfo}>
                                <div className={styles.roleName}>{name}</div>
                                <div className={styles.roleMeta}>
                                    <span>{t('locator.config.server')}: <span className={styles.roleServer}>{server}</span></span>
                                    <span aria-hidden="true">|</span>
                                    <span>{t('locator.config.uid')}: <span className={styles.roleUid}>{roleId}</span></span>
                                </div>
                            </div>
                            <div className={styles.roleTag}>{tag}</div>
                        </>
                    )}
                </div>

                <div className={classNames(profileStyles.profileActions, styles.configActions)}>
                    <EntryButton
                        onClick={onChangeBinding}
                        disabled={saving}
                        label={t('locator.binding.changeBinding')}
                    />
                    <EntryButton
                        onClick={() => {
                            void handleUnlink();
                        }}
                        disabled={saving}
                        label={saving ? (t('common.loading')) : (t('locator.binding.unlink'))}
                    />
                </div>

                <div className={classNames(profileStyles.profileDivider, styles.configDivider)} data-label={t('locator.config.scopeTitle')}></div>
                <div className={styles.configHint}>
                    {t('locator.config.scopeHint')}
                </div>
                <div className={styles.scopeList}>
                    {SCOPES.map((item) => (
                        <button
                            key={item}
                            type="button"
                            className={classNames(styles.scopeItem, scope.includes(item) && styles.active)}
                            onClick={() => toggleScope(item)}
                            aria-pressed={scope.includes(item)}
                            disabled={!trackPoints}
                        >
                            <div className={styles.scopeMain}>{t(`locator.config.scope.${item}.title`)}</div>
                            <div className={styles.scopeDesc}>{parse(t(`locator.config.scope.${item}.desc`))}</div>
                        </button>
                    ))}
                </div>

                <div className={profileStyles.profileDivider} data-label={t('locator.config.featureTitle')}></div>
                <div className={styles.featureGrid}>
                    <Trigger
                        isActive={trackPoints}
                        onToggle={toggleTrackPoints}
                        label={t('locator.config.trackPoints')}
                        className={styles.featureTrigger}
                    />
                    <Trigger
                        isActive={centerOnPosition}
                        onToggle={toggleCenterOnPosition}
                        label={t('locator.config.centerOnPosition')}
                        className={styles.featureTrigger}
                    />
                    <Trigger
                        isActive={false}
                        label={t('locator.config.heatmap')}
                        disabled
                        className={styles.featureTrigger}
                    />
                </div>
                <div className={styles.featureNote}>
                    {featureNote}
                </div>

                <div
                    className={styles.bindingError}
                    data-removed={isErrorRemoved ? 'true' : 'false'}
                    data-text={errorText}
                    aria-live="polite"
                >
                    {errorText}
                </div>
            </div>
        </Modal>
    );
};

export default React.memo(LocationConfig);
