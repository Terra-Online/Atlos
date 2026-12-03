import { EntryButton } from '@/component/button/EntryButton';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
    EFBackendError,
    getEFRoles,
    refreshEFRoles,
    switchEFRole,
    unlinkEFBinding,
    type EFBindingRoleSummary,
    type EFBindingSummary,
    type EFProvider,
    readEFTrackerConf,
    saveEFTrackerConf,
    type EFTrackerConf,
    type EFTrackerScope,
} from '@/services/endfield';
import { getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import ConfigIcon from '@/assets/images/UI/config.svg?react';
import { LOCATOR_REMINDER_SCOPE_OPTIONS } from '@/pages/locator/proximityConfig';
import { disableSession, syncTrackerConfBinding } from '@/pages/locator/session';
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
    onBindingSwitched?: (binding: EFBindingSummary) => void;
}

const tagFor = (serverName?: string, provider?: EFProvider): string => {
    if (provider === 'skland') return 'CN';
    const name = serverName?.toLowerCase() ?? '';
    if (/europe|america/.test(name)) return 'EU/AMER';
    if (/asia|apac|\b(?:tw|hk|mo|jp|kr)\b/.test(name)) return 'APAC';
    return provider === 'skport' ? 'GLOBAL' : 'CN';
};

const roleKey = ({ provider, serverId, roleId }: EFBindingSummary | EFBindingRoleSummary): string =>
    `${provider}:${serverId}:${roleId}`;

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
        bindingVersion: binding.bindingVersion,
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
        bindingVersion: binding.bindingVersion,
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
        bindingVersion: binding.bindingVersion,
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
    onBindingSwitched,
}) => {
    const t = useTranslateUI();
    const locale = useLocale();
    const uid = useAuthStore((state) => state.sessionUser?.uid);
    const captureOwner = useRequestOwner();
    const [binding, setBinding] = useState<EFBindingSummary | null>(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const [mode, setMode] = useState<'config' | 'switch'>('config');
    const [roles, setRoles] = useState<EFBindingRoleSummary[]>([]);
    const [rolesState, setRolesState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
    const [switchingKey, setSwitchingKey] = useState<string | null>(null);
    const [refreshing, setRefreshing] = useState(false);
    const [switchNotice, setSwitchNotice] = useState('');
    const requestEpisode = useRef<AbortController | null>(null);
    const [scope, setScope] = useState<EFTrackerScope[]>(() => readScope());
    const [trackPoints, setTrackPoints] = useState(() => readTrackPoints());
    const [centerOnPosition, setCenterOnPosition] = useState(() => readCenterOnPosition());
    const errorText = error ?? '';
    const shouldShowError = open && Boolean(errorText);
    const isErrorRemoved = !shouldShowError;

    const cancelRequest = useCallback(() => {
        requestEpisode.current?.abort();
        requestEpisode.current = null;
    }, []);

    const beginRequest = useCallback(() => {
        cancelRequest();
        const isOwnerCurrent = captureOwner();
        const controller = new AbortController();
        requestEpisode.current = controller;
        const isCurrent = () => requestEpisode.current === controller && !controller.signal.aborted && isOwnerCurrent();
        return { signal: controller.signal, isCurrent };
    }, [cancelRequest, captureOwner]);

    const resetSwitcher = useCallback(() => {
        setMode('config');
        setRoles([]);
        setRolesState('idle');
        setSwitchingKey(null);
        setRefreshing(false);
        setSwitchNotice('');
    }, []);

    const readStatus = useCallback(() => {
        if (!uid) return;
        const { signal, isCurrent } = beginRequest();
        void loadBindingStatus(signal)
            .then((status) => {
                if (!isCurrent()) return;
                setCachedBinding(uid, status.binding);
                setBinding(status.binding);
                setLoading(false);
            })
            .catch((error: unknown) => {
                if (isCurrent() && isBindingUnauthorized(error)) openOemAuthModal('login');
            });
    }, [beginRequest, uid]);

    useEffect(() => {
        resetSwitcher();
        setSaving(false);
        setError('');
        if (!open) return;
        const cached = getCachedBinding(uid);
        setBinding(cached.value);
        setLoading(!cached.hit);
        setScope(readScope());
        setTrackPoints(readTrackPoints());
        setCenterOnPosition(readCenterOnPosition());
        readStatus();
        return cancelRequest;
    }, [cancelRequest, open, readStatus, resetSwitcher, uid]);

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
        const { isCurrent } = beginRequest();
        if (!isCurrent()) return;
        setError('');
        setSaving(true);
        try {
            const result = await unlinkEFBinding();
            if (!isCurrent()) return;
            if (uid) setCachedBinding(uid, result.binding);
            disableSession();
            onBindingRemoved?.();
            onClose();
        } catch (err) {
            if (!isCurrent()) return;
            setError(err instanceof Error ? err.message : (t('locator.errors.unlinkFailed')));
        } finally {
            if (isCurrent()) setSaving(false);
        }
    }, [beginRequest, onBindingRemoved, onClose, saving, t, uid]);

    const commitBinding = (next: EFBindingSummary, notify = false) => {
        if (uid) setCachedBinding(uid, next);
        syncTrackerConfBinding(next);
        setBinding(next);
        setLoading(false);
        const changed = !binding || binding.bound !== next.bound || binding.enabled !== next.enabled ||
            roleKey(binding) !== roleKey(next) || binding.bindingVersion !== next.bindingVersion;
        if (!next.bound && readEFTrackerConf()?.enabled) disableSession();
        if (notify || changed) onBindingSwitched?.(next);
    };

    const loadRoles = async (notice = '') => {
        const { signal, isCurrent } = beginRequest();
        setMode('switch');
        setRolesState('loading');
        setSwitchingKey(null);
        setSwitchNotice(notice);
        try {
            const result = await getEFRoles(signal);
            if (!isCurrent()) return;
            commitBinding(result.binding);
            setRoles(result.roles);
            setRolesState('ready');
        } catch (error) {
            if (!isCurrent()) return;
            if (isBindingUnauthorized(error)) openOemAuthModal('login');
            setRolesState('error');
        }
    };

    const refreshRoles = async () => {
        const { signal, isCurrent } = beginRequest();
        setRefreshing(true);
        setSwitchNotice('');
        try {
            const result = await refreshEFRoles({}, signal);
            if (!isCurrent()) return;
            commitBinding(result.binding);
            setRoles(result.roles);
            setRolesState('ready');
            if (result.results.some(({ status }) => status === 'unavailable')) {
                const allUnavailable = result.results.every(({ status }) => status === 'unavailable');
                setSwitchNotice(t(allUnavailable ? 'locator.roles.refreshFailed' : 'locator.roles.partialRefresh'));
            } else if (result.needsReauth) {
                setSwitchNotice(t('locator.roles.needsReauth'));
            }
        } catch (error) {
            if (!isCurrent()) return;
            if (isBindingUnauthorized(error)) openOemAuthModal('login');
            setSwitchNotice(t('locator.roles.refreshFailed'));
        } finally {
            if (isCurrent()) setRefreshing(false);
        }
    };

    const switchRole = async (role: EFBindingRoleSummary) => {
        const { signal, isCurrent } = beginRequest();
        setSwitchingKey(roleKey(role));
        setSwitchNotice('');
        try {
            const result = await switchEFRole({
                provider: role.provider,
                serverId: role.serverId,
                roleId: role.roleId,
                expectedVersion: binding?.bindingVersion,
            }, signal);
            if (!isCurrent()) return;
            commitBinding(result.binding, true);
            setRoles(result.roles);
            setMode('config');
        } catch (error) {
            if (!isCurrent()) return;
            if (error instanceof EFBackendError) {
                if (error.code === 'ENDFIELD_BINDING_VERSION_CONFLICT' || error.code === 'ENDFIELD_ROLE_NOT_FOUND') {
                    void loadRoles(t('locator.roles.changed'));
                    return;
                }
                if (error.code === 'ENDFIELD_ACCOUNT_REAUTH_REQUIRED') {
                    setRoles((saved) => saved.map((item) => item.accountId === role.accountId ? { ...item, needsReauth: true } : item));
                    setSwitchNotice(t('locator.roles.needsReauth'));
                    return;
                }
            }
            if (isBindingUnauthorized(error)) openOemAuthModal('login');
            setSwitchNotice(t('locator.roles.switchFailed'));
        } finally {
            if (isCurrent()) setSwitchingKey(null);
        }
    };

    const back = () => {
        cancelRequest();
        resetSwitcher();
        if (loading || switchingKey || refreshing) readStatus();
    };

    const tag = tagFor(binding?.serverName, binding?.provider);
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
            onClose={() => { cancelRequest(); onClose(); }}
            title={t(mode === 'switch' ? 'locator.roles.title' : 'locator.config.title')}
            icon={<ConfigIcon />}
            iconScale={0.8}
        >
            <div className={styles.configPane}>
                {mode === 'switch' ? (<>
                    <div aria-live="polite" className={styles.switchStatus}>
                        {rolesState === 'loading' && t('common.loading')}
                        {rolesState === 'error' && t('locator.roles.refreshFailed')}
                        {rolesState === 'ready' && roles.length === 0 && t('locator.roles.empty')}
                    </div>
                    {rolesState === 'ready' && roles.length > 0 && (
                        <div className={classNames(styles.roleSelectList, styles.savedRoleList)} aria-busy={refreshing || switchingKey !== null}>
                            {roles.map((role) => {
                                const key = roleKey(role);
                                const active = Boolean(binding?.bound && key === roleKey(binding));
                                const canReenable = active && binding?.enabled === false;
                                const meta = [
                                    role.provider.toUpperCase(),
                                    role.serverName || `${t('locator.config.server')} ${role.serverId}`,
                                    role.level > 0 ? `Lv.${role.level}` : '',
                                    `${t('locator.config.uid')}: ${role.roleId}`,
                                ].filter(Boolean).join(' · ');
                                return (
                                    <button
                                        key={key}
                                        type="button"
                                        className={classNames(styles.roleOption, active && styles.roleOptionActive)}
                                        aria-current={active ? 'true' : undefined}
                                        disabled={refreshing || switchingKey !== null || (active && !canReenable) || (role.needsReauth && !canReenable)}
                                        onClick={() => { void switchRole(role); }}
                                    >
                                        <span className={styles.savedRoleName}>
                                            <span className={styles.roleOptionName}>{role.nickname || role.roleId}</span>
                                            {active && <span className={styles.roleBadge}>{t('locator.roles.current')}</span>}
                                            {role.needsReauth && <span className={styles.roleBadge}>{t('locator.roles.needsReauth')}</span>}
                                            {switchingKey === key && <span className={styles.roleBadge}>{t('common.loading')}</span>}
                                        </span>
                                        <span className={styles.roleOptionMeta}>{meta}</span>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                    <div className={styles.bindingError} data-removed={!switchNotice} data-text={switchNotice} aria-live="polite">
                        {switchNotice}
                    </div>
                    <div className={classNames(profileStyles.profileActions, styles.configActions)}>
                        <EntryButton onClick={() => { void refreshRoles(); }} disabled={rolesState === 'loading' || refreshing || switchingKey !== null}
                            label={t(refreshing ? 'common.loading' : 'locator.roles.refresh')} />
                        <EntryButton onClick={back} label={t('locator.roles.back')} />
                        <EntryButton className={profileStyles.profileActionWide}
                            onClick={() => { cancelRequest(); onChangeBinding(); }} label={t('locator.roles.authorize')} />
                    </div>
                </>) : (<>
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
                            onClick={() => { void loadRoles(); }}
                            disabled={saving}
                            label={t('locator.binding.changeBinding')}
                        />
                        <EntryButton
                            onClick={() => {
                                void handleUnlink();
                            }}
                            disabled={saving}
                            label={t(saving ? 'common.loading' : 'locator.roles.unlinkAll')}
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
                </>)}
            </div>
        </Modal>
    );
};

export default React.memo(LocationConfig);
