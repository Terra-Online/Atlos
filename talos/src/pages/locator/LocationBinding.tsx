import { EntryButton } from '@/component/button/EntryButton';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import Modal, { type ModalProps } from '@/component/modal/modal';
import PopoverTooltip from '@/component/popover/popover';
import { TabView, type TabViewItem } from '@/component/tabView';
import { useAuthStore } from '@/store/auth';
import { useLocale, useTranslateUI } from '@/locale';
import { docsLinks as makeDocsLinks, linksTpl } from '@/lib/i18n/docsLink';
import {
    bindEFRole,
    captureBindingProjection,
    captureBindingSelection,
    exchangeEFToken,
    getEFBindingStatusFresh,
    seedBindingStatusMemoryCache,
    type EFBindingSummary,
    type EFRoleOption,
} from '@/services/endfield';
import { readEFTrackerConf } from '@/services/endfield';
import { setCachedBinding } from '@/services/cache/backend';
import profileStyles from '@/component/shared/account/profile/profile.module.scss';
import BindingIcon from '@/assets/logos/binding.svg?react';
import {
    inferLocatorAccountModeFromBaseUrl,
    type LocatorAccountMode,
} from '@/pages/locator/endfieldHosts';
import {
    applyRole,
    cleanToken,
    extractToken,
    syncTrackerConfBinding,
} from '@/pages/locator/session';
import styles from '@/pages/locator/Locator.module.scss';
import { HeatmapContribution } from './HeatmapContribution';
import { useRequestOwner } from './useRequestOwner';

const BIND_COUNTDOWN_SECONDS = 5;
const SKLAND_DEVICE_VERIFICATION_ERROR = '需要进行设备验证';

type Flow = { id: string; expectedUid: string; isSelectionCurrent: () => boolean };

interface LocationBindingProps {
    open: boolean;
    onClose: () => void;
    onBound?: (binding: EFBindingSummary) => void;
    modalSize?: ModalProps['size'];
    enableLocatorOnBound?: boolean;
}

const LocationBinding: React.FC<LocationBindingProps> = ({
    open,
    onClose,
    onBound,
    modalSize = 'l',
    enableLocatorOnBound = true,
}) => {
    const t = useTranslateUI();
    const locale = useLocale();
    const existingTrackerConfig = useMemo(() => readEFTrackerConf(), []);
    const [accountMode, setAccountMode] = useState<LocatorAccountMode>(
        inferLocatorAccountModeFromBaseUrl(existingTrackerConfig?.baseUrl),
    );
    const [step, setStep] = useState<'auth' | 'role'>('auth');
    const [roleOptions, setRoleOptions] = useState<EFRoleOption[]>([]);
    const [selectedRoleKey, setSelectedRoleKey] = useState('');
    const [flow, setFlow] = useState<Flow>();
    const [tokenInput, setTokenInput] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [countdown, setCountdown] = useState(BIND_COUNTDOWN_SECONDS);
    const uid = useAuthStore((state) => state.sessionUser?.uid);
    const captureOwner = useRequestOwner();
    const requestRef = useRef<object | null>(null);
    const [preferenceReady, setPreferenceReady] = useState(false);
    const verifiedUid = useRef<string | undefined>(undefined);
    const bindDisabled = !open || !uid || !preferenceReady || loading || countdown > 0;
    const errorText = error ?? '';
    const shouldShowError = open && Boolean(errorText);
    const isErrorRemoved = !shouldShowError;
    const isSklandDeviceVerificationError = accountMode === 'skland'
        && errorText === SKLAND_DEVICE_VERIFICATION_ERROR;

    const reset = useCallback(() => {
        setError('');
        setStep('auth');
        setRoleOptions([]);
        setSelectedRoleKey('');
        setFlow(undefined);
        setTokenInput('');
        setLoading(false);
        setCountdown(BIND_COUNTDOWN_SECONDS);
    }, []);

    const onReadyChange = useCallback((ready: boolean) => {
        // A save can start before React commits the disabled binding button.
        verifiedUid.current = ready ? uid : undefined;
        setPreferenceReady(ready);
        if (!ready) {
            requestRef.current = null;
            setLoading(false);
        }
    }, [uid]);

    useLayoutEffect(() => {
        onReadyChange(false);
    }, [onReadyChange, open]);

    useLayoutEffect(() => {
        reset();
        return () => { requestRef.current = null; };
    }, [captureOwner, open, reset]);

    const close = useCallback(() => {
        if (loading) return;
        reset();
        onClose();
    }, [loading, onClose, reset]);

    useEffect(() => {
        if (!open) return undefined;
        setCountdown(BIND_COUNTDOWN_SECONDS);
        const timer = window.setInterval(() => {
            setCountdown((value) => Math.max(0, value - 1));
        }, 1000);
        return () => window.clearInterval(timer);
    }, [open]);

    const finishBind = useCallback((mode: LocatorAccountMode, role: EFRoleOption, binding: EFBindingSummary) => {
        if (enableLocatorOnBound) {
            applyRole(mode, role);
        }
        onBound?.(binding);
        reset();
        onClose();
    }, [reset, onClose, enableLocatorOnBound, onBound]);

    const submitRole = useCallback(async (
        nextFlow: Flow,
        role: EFRoleOption,
        mode: LocatorAccountMode,
        isCurrent: () => boolean,
    ) => {
        if (!isCurrent()) return;
        const { expectedUid } = nextFlow;
        if (expectedUid !== verifiedUid.current || !nextFlow.isSelectionCurrent()) {
            reset();
            setError(t('locator.roles.changed'));
            return;
        }
        const { binding } = await bindEFRole(nextFlow.id, role, expectedUid);
        if (!isCurrent()) return;
        if (nextFlow.isSelectionCurrent() && setCachedBinding(expectedUid, binding)) {
            finishBind(mode, role, binding);
            return;
        }

        // A different tab changed the binding while the request was in flight.
        // Reconcile server state without starting tracking or invoking a pending import.
        const isProjectionCurrent = captureBindingProjection(expectedUid);
        const fresh = await getEFBindingStatusFresh().catch(() => null);
        if (!isCurrent()) return;
        if (fresh && isProjectionCurrent() && setCachedBinding(expectedUid, fresh.binding)) {
            syncTrackerConfBinding(fresh.binding);
            seedBindingStatusMemoryCache(fresh.binding);
        }
        reset();
        setError(t('locator.roles.changed'));
    }, [finishBind, reset, t]);

    const loadRoles = useCallback(async (
        nextFlow: Flow,
        roles: EFRoleOption[],
        mode: LocatorAccountMode,
        isCurrent: () => boolean,
    ) => {
        if (!isCurrent()) return;
        if (!roles.length) {
            throw new Error(t('locator.errors.noRole'));
        }

        if (roles.length === 1) {
            await submitRole(nextFlow, roles[0], mode, isCurrent);
            return;
        }

        const defaultRole = roles.find((role) => role.isDefault) ?? roles[0];
        setRoleOptions(roles);
        setSelectedRoleKey(`${defaultRole.serverId}:${defaultRole.roleId}`);
        setFlow(nextFlow);
        setAccountMode(mode);
        setStep('role');
    }, [submitRole, t]);

    const bindByToken = useCallback(async (expectedUid: string, isCurrent: () => boolean) => {
        const accountToken = extractToken(tokenInput);
        if (!accountToken) {
            setError(t('locator.errors.tokenRequired'));
            return;
        }

        const isSelectionCurrent = captureBindingSelection(expectedUid);
        const exchanged = await exchangeEFToken(accountMode, accountToken, expectedUid);
        await loadRoles({ id: exchanged.flowId, expectedUid, isSelectionCurrent }, exchanged.roles, accountMode, isCurrent);
    }, [accountMode, t, loadRoles, tokenInput]);

    const confirmRole = useCallback(async (isCurrent: () => boolean) => {
        const role = roleOptions.find((item) => `${item.serverId}:${item.roleId}` === selectedRoleKey);
        if (!role || !flow?.id) {
            setError(t('locator.errors.roleRequired'));

            return;
        }
        await submitRole(flow, role, accountMode, isCurrent);
    }, [accountMode, submitRole, flow, t, roleOptions, selectedRoleKey]);

    const handleBind = useCallback(async () => {
        const expectedUid = verifiedUid.current;
        if (bindDisabled || !expectedUid || expectedUid !== uid || requestRef.current) return;
        const ownerCurrent = captureOwner();
        if (!ownerCurrent()) return;
        const request = {};
        requestRef.current = request;
        const isCurrent = () => requestRef.current === request && ownerCurrent() && verifiedUid.current === expectedUid;
        setError('');
        setLoading(true);
        try {
            if (step === 'auth') await bindByToken(expectedUid, isCurrent);
            else await confirmRole(isCurrent);
        } catch (err) {
            if (!isCurrent()) return;
            setError(err instanceof Error ? err.message : t('locator.errors.bindingFailed'));
        } finally {
            if (isCurrent()) {
                requestRef.current = null;
                setLoading(false);
            }
        }
    }, [bindByToken, bindDisabled, captureOwner, confirmRole, step, t, uid]);

    const switchMode = useCallback((mode: LocatorAccountMode) => {
        if (loading) return;
        setAccountMode(mode);
        setError('');
        setTokenInput('');
        setStep('auth');
        setRoleOptions([]);
        setSelectedRoleKey('');
        setFlow(undefined);
    }, [loading]);

    const providerInfo = useMemo(() => ({
        skland: {
            link: 'https://www.skland.com',
            officialLink: 'https://endfield.hypergryph.com',
            apiLink: 'https://web-api.hypergryph.com/account/info/hg',
        },
        skport: {
            link: 'https://www.skport.com',
            officialLink: 'https://endfield.gryphline.com',
            apiLink: 'https://web-api.gryphline.com/cookie_store/account_token',
        },
    } as const), []);

    const providerName = accountMode === 'skport'
        ? 'SKPORT'
        : locale.toLowerCase().startsWith('zh-cn')
            ? '\u68ee\u7a7a\u5c9b'
            : locale.toLowerCase().startsWith('zh-hk')
                ? '\u68ee\u7a7a\u5cf6'
                : 'SKLAND';
    const premiseText = useMemo(() => (
        t('locator.binding.premise').replace('{provider}', providerName)
    ), [providerName, t]);

    const tabItems: TabViewItem[] = useMemo(() => [
        {
            key: 'skland',
            disabled: loading,
            label: t('locator.binding.chinaTab'),
            description: (
                <ol className={styles.bindStep}>
                    <li>{linksTpl(t('locator.binding.Step0'), { link: providerInfo.skland.officialLink })}</li>
                    <li>{linksTpl(t('locator.binding.Step1.skland'), { link: providerInfo.skland.apiLink })}</li>
                    <li>{t('locator.binding.Step2')}</li>
                </ol>
            ),
        },
        {
            key: 'skport',
            disabled: loading,
            label: t('locator.binding.globalTab'),
            description: (
                <ol className={styles.bindStep}>
                    <li>{linksTpl(t('locator.binding.Step0'), { link: providerInfo.skport.officialLink })}</li>
                    <li>{linksTpl(t('locator.binding.Step1.skport'), { link: providerInfo.skport.apiLink })}</li>
                    <li>{t('locator.binding.Step2')}</li>
                </ol>
            ),
        },
    ], [providerInfo, t, loading]);

    const bindLabelTemplate = enableLocatorOnBound
        ? t('locator.binding.bindWithCountdown')
        : t('locator.binding.bindOnlyWithCountdown');
    const bindLabel = countdown > 0
        ? bindLabelTemplate.replace('{sec}', String(countdown))
        : enableLocatorOnBound
            ? t('locator.binding.bind')
            : t('locator.binding.bindOnly');
    const docLinks = useMemo(() => makeDocsLinks(locale), [locale]);
    const docsText = useMemo(() => (
        linksTpl(
            t('locator.binding.docsLinks'),
            {
                tos: docLinks.tos,
                privacy: docLinks.privacy,
                data: docLinks.dataCollection,
                disclaimer: docLinks.disclaimer,
            },
        )
    ), [docLinks, t]);

    return (
        <Modal
            open={open}
            size={modalSize}
            onClose={close}
            showClose={!loading}
            maskClosable={!loading}
            closeOnEsc={!loading}
            title={t('locator.binding.title')}
            icon={<BindingIcon />}
            iconScale={0.86}
        >
            <div className={styles.bindingForm}>
                <TabView
                    items={tabItems}
                    activeKey={accountMode}
                    onChange={(key) => switchMode(key as LocatorAccountMode)}
                    fill
                />

                {step === 'auth' ? (
                    <div className={styles.bindingFields}>
                        <textarea
                            className={styles.tokenTextarea}
                            value={tokenInput}
                            onChange={(event) => setTokenInput(cleanToken(event.target.value))}
                            placeholder={'{"code":0,"data":{"content":"..."}}'}
                            spellCheck={false}
                        />
                    </div>
                ) : (
                    <div className={styles.roleSelectList}>
                        {roleOptions.map((role) => {
                            const key = `${role.serverId}:${role.roleId}`;
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    className={classNames(styles.roleOption, selectedRoleKey === key && styles.roleOptionActive)}
                                    onClick={() => setSelectedRoleKey(key)}
                                >
                                    <div className={styles.roleOptionName}>{role.nickname || role.roleId}</div>
                                    <div className={styles.roleOptionMeta}>
                                        {role.serverName || role.serverType || `${t('locator.config.server')} ${role.serverId}`}
                                        {' · '}
                                        {'Lv.'}
                                        {role.level}
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                )}

                <div
                    className={classNames(styles.bindingError, isSklandDeviceVerificationError && styles.bindingErrorRich)}
                    data-removed={isErrorRemoved ? 'true' : 'false'}
                    data-text={isSklandDeviceVerificationError ? '' : errorText}
                    aria-live="polite"
                >
                    {isSklandDeviceVerificationError ? (
                        <>
                            <span>{SKLAND_DEVICE_VERIFICATION_ERROR}。</span>
                            {' '}
                            <span className={styles.policyReminder}>
                                <PopoverTooltip
                                    placement="top"
                                    gap={8}
                                    trigger="press"
                                    content={(
                                        <span className={styles.deviceVerificationPopover}>
                                            注册/登录<span className="keyword">森空岛</span> » 右上角<span className="keyword">设置</span> » 通行证与账号安全 » 账号安全管理 » 设备管理 » 关闭<span className="keyword">新设备登录身份验证</span>
                                        </span>
                                    )}
                                >
                                    <button
                                        type="button"
                                        className={styles.deviceVerificationHelp}
                                    >
                                        如何解决？
                                    </button>
                                </PopoverTooltip>
                            </span>
                        </>
                    ) : errorText}
                </div>

                <div className={styles.bindingFooter}>
                    {open && uid && (
                        <HeatmapContribution key={uid} onReadyChange={onReadyChange} disabled={loading} />
                    )}
                    <div className={styles.policyReminder}>
                        <span>{linksTpl(premiseText, { link: providerInfo[accountMode].link })}</span>
                        <span>{t('locator.binding.docsLead')}</span>
                        <span>{docsText}</span>
                    </div>
                    <div className={classNames(styles.singleAction, profileStyles.profileActions)}>
                        <EntryButton
                            onClick={() => {
                                void handleBind();
                            }}
                            disabled={bindDisabled}
                            label={loading
                                ? t('common.loading')
                                : bindLabel}
                        />
                    </div>
                </div>
            </div>
        </Modal>
    );
};

export default React.memo(LocationBinding);
