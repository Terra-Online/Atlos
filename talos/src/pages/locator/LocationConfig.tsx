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
    captureBindingProjection,
    captureBindingSelection,
    getEFBindingStatusFresh,
    getEFRoles,
    refreshEFRoles,
    switchEFRole,
    unlinkEFBinding,
    type EFBindingRoleSummary,
    type EFBindingSummary,
    type EFProvider,
    readEFTrackerConf,
    readEFTrackerPreferences,
    saveEFTrackerPreferences,
    subscribeBindingChanges,
    type EFTrackerScope,
} from '@/services/endfield';
import { getBindingSummaryKey, getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import ConfigIcon from '@/assets/images/UI/config.svg?react';
import { LOCATOR_REMINDER_SCOPE_OPTIONS } from '@/pages/locator/proximityConfig';
import { disableSession, suspendSessionForSwitch, syncTrackerConfBinding } from '@/pages/locator/session';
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
    if (!provider) return '-';
    if (provider === 'skland') return 'CN';
    const name = serverName?.toLowerCase() ?? '';
    if (/europe|amer|\b(?:na|us)\b/.test(name)) return 'EU/AMER';
    if (/\beu\b/.test(name)) return 'EU';
    if (/asia|apac|\b(?:tw|hk|mo|jp|kr|sea)\b/.test(name)) return 'APAC';
    if (/china|官服|b服|国服|\bcn\b/.test(name)) return 'CN';
    return 'GLOBAL';
};

const roleKey = ({ provider, serverId, roleId }: EFBindingSummary | EFBindingRoleSummary): string =>
    `${provider}:${serverId}:${roleId}`;

const readScope = (): EFTrackerScope[] => {
    const scope = readEFTrackerPreferences().scope;
    return scope && scope.length ? scope : ['balanced'];
};

const readTrackPoints = (): boolean =>
    readEFTrackerPreferences().trackPoints ?? true;

const readCenterOnPosition = (): boolean =>
    readEFTrackerPreferences().centerOnPosition ?? false;

type SwitchOwner = { uid: string; sessionOwnerVersion: number };
const isSwitchOwnerCurrent = (owner: SwitchOwner): boolean => {
    const state = useAuthStore.getState();
    return state.sessionUser?.uid === owner.uid && state.sessionOwnerVersion === owner.sessionOwnerVersion;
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
    const captureOwner = useRequestOwner('owner');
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
    const requestEpisode = useRef<{ controller: AbortController; read?: 'status' | 'roles' } | null>(null);
    const switchRequest = useRef<SwitchOwner | null>(null);
    const [scope, setScope] = useState<EFTrackerScope[]>(() => readScope());
    const [trackPoints, setTrackPoints] = useState(() => readTrackPoints());
    const [centerOnPosition, setCenterOnPosition] = useState(() => readCenterOnPosition());
    const errorText = error ?? '';
    const switchNoticeText = switchNotice && t(switchNotice);
    const shouldShowError = open && Boolean(errorText);
    const isErrorRemoved = !shouldShowError;

    const cancelRequest = useCallback(() => {
        requestEpisode.current?.controller.abort();
        requestEpisode.current = null;
    }, []);

    const beginRequest = useCallback((read?: 'status' | 'roles') => {
        cancelRequest();
        const isOwnerCurrent = captureOwner();
        const controller = new AbortController();
        const request = { controller, read };
        requestEpisode.current = request;
        const isCurrent = () => requestEpisode.current === request && !controller.signal.aborted && isOwnerCurrent();
        const finish = () => { if (requestEpisode.current === request) requestEpisode.current = null; };
        return { signal: controller.signal, isCurrent, finish };
    }, [cancelRequest, captureOwner]);

    const isSwitchPending = useCallback(() => switchRequest.current !== null && isSwitchOwnerCurrent(switchRequest.current), []);

    const resetSwitcher = useCallback(() => {
        setMode('config');
        setRoles([]);
        setRolesState('idle');
        setRefreshing(false);
        setSwitchNotice('');
    }, []);

    const commitBinding = useCallback((next: EFBindingSummary, updateUI: boolean, notify = false): boolean => {
        const previous = getCachedBinding(uid).value;
        if (uid && !setCachedBinding(uid, next)) return false;
        if (!syncTrackerConfBinding(next)) return false;
        if (updateUI) {
            setBinding(next);
            setLoading(false);
        }
        if (notify || getBindingSummaryKey(previous) !== getBindingSummaryKey(next)) onBindingSwitched?.(next);
        return true;
    }, [onBindingSwitched, uid]);

    const reconcileBinding = useCallback(async (
        isCurrent: () => boolean,
        isUICurrent: () => boolean,
        signal?: AbortSignal,
    ): Promise<EFBindingSummary | null> => {
        const isProjectionCurrent = captureBindingProjection(uid);
        const { binding } = await getEFBindingStatusFresh(signal);
        return isCurrent() && isProjectionCurrent() && commitBinding(binding, isUICurrent()) ? binding : null;
    }, [commitBinding, uid]);

    const readStatus = useCallback(() => {
        if (!uid) return;
        const { signal, isCurrent, finish } = beginRequest('status');
        const isProjectionCurrent = captureBindingProjection(uid);
        void loadBindingStatus(signal)
            .then((status) => {
                if (!isCurrent()) return;
                finish();
                if (!isProjectionCurrent() || !commitBinding(status.binding, true)) {
                    setBinding(getCachedBinding(uid).value);
                    setLoading(false);
                }
            })
            .catch((error: unknown) => {
                if (isCurrent() && isProjectionCurrent() && isBindingUnauthorized(error)) openOemAuthModal('login');
            })
            .finally(finish);
    }, [beginRequest, commitBinding, uid]);

    useEffect(() => {
        resetSwitcher();
        if (!isSwitchPending()) setSwitchingKey(null);
        setSaving(false);
        setError('');
        if (!open) return;
        const cached = getCachedBinding(uid);
        setBinding(cached.value);
        setLoading(!cached.hit);
        setScope(readScope());
        setTrackPoints(readTrackPoints());
        setCenterOnPosition(readCenterOnPosition());
        const unsubscribe = subscribeBindingChanges(() => {
            const read = requestEpisode.current?.read;
            if (read) cancelRequest();
            if (read === 'roles') {
                setRolesState('idle');
                setSwitchNotice('locator.roles.changed');
            }
            const updated = getCachedBinding(uid);
            if (updated.hit || read === 'status') {
                setBinding(updated.value);
                setLoading(false);
            }
        });
        if (!isSwitchPending()) readStatus();
        return () => { unsubscribe(); cancelRequest(); };
    }, [cancelRequest, isSwitchPending, open, readStatus, resetSwitcher, uid]);

    const toggleScope = useCallback((item: EFTrackerScope) => {
        const next = scope.includes(item) ? scope.filter((value) => value !== item) : [...scope, item];
        setScope(next);
        saveEFTrackerPreferences({ scope: next });
    }, [scope]);

    const toggleTrackPoints = useCallback((active: boolean) => {
        setTrackPoints(active);
        saveEFTrackerPreferences({ trackPoints: active });
    }, []);

    const toggleCenterOnPosition = useCallback((active: boolean) => {
        setCenterOnPosition(active);
        const current = readEFTrackerConf();
        saveEFTrackerPreferences({ centerOnPosition: active });
        if (active && !current?.centerOnPosition && current?.enabled) {
            const locator = useLocatorStore.getState();
            if (locator.viewMode === 'detached') locator.setViewMode('tracking');
        }
    }, []);

    const handleUnlink = useCallback(async () => {
        if (saving) return;
        const { signal, isCurrent, finish } = beginRequest();
        if (!isCurrent()) return;
        const isSelectionCurrent = captureBindingSelection(uid);
        setError('');
        setSaving(true);
        try {
            const result = await unlinkEFBinding();
            if (!isCurrent()) return;
            const next = isSelectionCurrent() && commitBinding(result.binding, true)
                ? result.binding
                : await reconcileBinding(isCurrent, isCurrent, signal);
            if (!isCurrent() || !next || next.bound) return;
            disableSession();
            onBindingRemoved?.();
            onClose();
        } catch (err) {
            if (!isCurrent()) return;
            setError(err instanceof Error ? err.message : (t('locator.errors.unlinkFailed')));
        } finally {
            if (isCurrent()) setSaving(false);
            finish();
        }
    }, [beginRequest, commitBinding, onBindingRemoved, onClose, reconcileBinding, saving, t, uid]);

    const loadRoles = async (notice = '') => {
        if (isSwitchPending()) return;
        const { signal, isCurrent, finish } = beginRequest('roles');
        const isProjectionCurrent = captureBindingProjection(uid);
        setMode('switch');
        setRolesState('loading');
        setSwitchNotice(notice);
        try {
            const result = await getEFRoles(signal);
            if (!isCurrent()) return;
            finish();
            if (!isProjectionCurrent() || !commitBinding(result.binding, true)) {
                setBinding(getCachedBinding(uid).value);
                setRolesState(roles.length ? 'ready' : 'idle');
                setSwitchNotice('locator.roles.changed');
                return;
            }
            setRoles(result.roles);
            setRolesState('ready');
        } catch (error) {
            if (!isCurrent()) return;
            if (isBindingUnauthorized(error)) openOemAuthModal('login');
            setRolesState('error');
        } finally {
            finish();
        }
    };

    const refreshRoles = async () => {
        const { signal, isCurrent, finish } = beginRequest();
        const isSelectionCurrent = captureBindingSelection(uid);
        setRefreshing(true);
        setSwitchNotice('');
        try {
            const result = await refreshEFRoles({}, signal);
            if (!isCurrent()) return;
            if (!isSelectionCurrent() || !commitBinding(result.binding, true)) {
                await reconcileBinding(isCurrent, isCurrent, signal);
                if (isCurrent()) setSwitchNotice('locator.roles.changed');
                return;
            }
            setRoles(result.roles);
            setRolesState('ready');
            if (result.results.some(({ status }) => status === 'unavailable')) {
                const allUnavailable = result.results.every(({ status }) => status === 'unavailable');
                setSwitchNotice(allUnavailable ? 'locator.roles.refreshFailed' : 'locator.roles.partialRefresh');
            } else if (result.needsReauth) {
                setSwitchNotice('locator.roles.needsReauth');
            }
        } catch (error) {
            if (!isCurrent()) return;
            if (isBindingUnauthorized(error)) openOemAuthModal('login');
            setSwitchNotice('locator.roles.refreshFailed');
        } finally {
            if (isCurrent()) setRefreshing(false);
            finish();
        }
    };

    const switchRole = async (role: EFBindingRoleSummary) => {
        if (!uid || role.needsReauth || isSwitchPending()) return;
        const owner = { uid, sessionOwnerVersion: useAuthStore.getState().sessionOwnerVersion };
        const isUICurrent = captureOwner();
        if (!isUICurrent() || !isSwitchOwnerCurrent(owner)) return;
        cancelRequest();
        switchRequest.current = owner;
        const isCurrent = () => switchRequest.current === owner && isSwitchOwnerCurrent(owner);
        const isSelectionCurrent = captureBindingSelection(uid);
        // The old socket can still emit frames after the server applies the switch.
        const releaseSuspension = suspendSessionForSwitch();
        let resume = true;
        const reconcileSwitch = async (notice: string) => {
            resume = false;
            const next = await reconcileBinding(isCurrent, isUICurrent);
            resume = next !== null;
            if (!isUICurrent()) return;
            if (next?.enabled && roleKey(next) === roleKey(role)) setMode('config');
            else setSwitchNotice(notice);
        };
        setSwitchingKey(roleKey(role));
        setSwitchNotice('');
        try {
            const result = await switchEFRole({
                provider: role.provider,
                serverId: role.serverId,
                roleId: role.roleId,
                expectedVersion: binding?.bindingVersion,
            }).catch(async (error: unknown) => {
                if (error instanceof EFBackendError && error.status < 500 && error.status !== 408) throw error;
                if (isCurrent()) await reconcileSwitch('locator.roles.switchFailed');
                return null;
            });
            // The server can commit after this dialog unmounts. The owner still
            // needs the confirmed selection so tracking follows the active role.
            if (!result || !isCurrent()) return;
            if (!isSelectionCurrent() || !commitBinding(result.binding, isUICurrent(), true)) {
                await reconcileSwitch('locator.roles.changed');
                return;
            }
            if (!isUICurrent()) return;
            setRoles(result.roles);
            setMode('config');
        } catch (error) {
            if (!isUICurrent()) return;
            if (error instanceof EFBackendError) {
                if (error.code === 'ENDFIELD_BINDING_VERSION_CONFLICT' || error.code === 'ENDFIELD_ROLE_NOT_FOUND') {
                    switchRequest.current = null;
                    setSwitchingKey(null);
                    void loadRoles('locator.roles.changed');
                    return;
                }
                if (error.code === 'ENDFIELD_ACCOUNT_REAUTH_REQUIRED') {
                    setRoles((saved) => saved.map((item) => item.accountId === role.accountId ? { ...item, needsReauth: true } : item));
                    setSwitchNotice('locator.roles.needsReauth');
                    return;
                }
            }
            if (isBindingUnauthorized(error)) openOemAuthModal('login');
            setSwitchNotice('locator.roles.switchFailed');
        } finally {
            releaseSuspension(resume);
            if (switchRequest.current === owner) {
                switchRequest.current = null;
                if (isUICurrent()) setSwitchingKey(null);
            }
        }
    };

    const back = () => {
        if (isSwitchPending()) return;
        cancelRequest();
        resetSwitcher();
        if (loading || refreshing) readStatus();
    };

    const tag = binding?.bound ? tagFor(binding.serverName, binding.provider) : '-';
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
            showClose={switchingKey === null}
            maskClosable={switchingKey === null}
            closeOnEsc={switchingKey === null}
            onClose={() => { if (!isSwitchPending()) { cancelRequest(); onClose(); } }}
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
                                    tagFor(role.serverName, role.provider),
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
                                        disabled={refreshing || switchingKey !== null || (active && !canReenable) || role.needsReauth}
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
                    <div className={styles.bindingError} data-removed={!switchNoticeText} data-text={switchNoticeText} aria-live="polite">
                        {switchNoticeText}
                    </div>
                    <div className={classNames(profileStyles.profileActions, styles.configActions)}>
                        <EntryButton onClick={() => { void refreshRoles(); }} disabled={rolesState === 'loading' || refreshing || switchingKey !== null}
                            label={t(refreshing ? 'common.loading' : 'locator.roles.refresh')} />
                        <EntryButton onClick={back} disabled={switchingKey !== null} label={t('locator.roles.back')} />
                        <EntryButton className={profileStyles.profileActionWide}
                            onClick={() => { if (!isSwitchPending()) { cancelRequest(); onChangeBinding(); } }}
                            disabled={switchingKey !== null} label={t('locator.roles.authorize')} />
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
