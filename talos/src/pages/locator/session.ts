import { useAuthStore } from '@/store/auth';
import {
    captureBindingProjection,
    getEFTrackerBindingKey,
    isBindingVersion,
    isOlderBindingVersion,
    isVersionedEFBinding,
    readEFTrackerConf,
    readEFTrackerPreferences,
    saveEFTrackerConf,
    type EFBindingSummary,
    type EFRoleOption,
    type EFTrackerConf,
} from '@/services/endfield';
import { getBindingSummaryKey, getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import { syncTrackerConfBinding, trackerConfForBinding } from '@/services/endfield/trackerBinding';
import {
    inferLocatorAccountModeFromBaseUrl,
    type LocatorAccountMode,
} from '@/pages/locator/endfieldHosts';
import { useLocatorStore } from '@/store/locator';
import { loadBindingStatus } from './bindingStatus';
import { getHeatmapSave } from './heatmapSaves';

export { syncTrackerConfBinding };

export const extractToken = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';

    try {
        const parsed = JSON.parse(trimmed) as {
            data?: {
                content?: unknown;
                accountToken?: unknown;
                token?: unknown;
            };
            content?: unknown;
            accountToken?: unknown;
            token?: unknown;
        };
        const content = parsed.data?.content
            ?? parsed.data?.accountToken
            ?? parsed.data?.token
            ?? parsed.content
            ?? parsed.accountToken
            ?? parsed.token;
        if (typeof content === 'string') return content.trim();
    } catch {
        const matched = trimmed.match(/"(?:content|accountToken|token)"\s*:\s*"([^"]+)"/);
        if (matched?.[1]) return matched[1].trim();
    }

    return trimmed;
};

export const cleanToken = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return raw;

    try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if ('msg' in parsed) {
            const { msg: _msg, ...rest } = parsed;
            return JSON.stringify(rest);
        }
    } catch {
        return raw.replace(/,?\s*"msg"\s*:\s*"[^"]*"\s*/g, (match) => (match.trimStart().startsWith(',') ? '' : ''));
    }

    return raw;
};

export const applyRole = (
    accountMode: LocatorAccountMode,
    role: EFRoleOption,
): void => {
    const bindingUid = useAuthStore.getState().sessionUser?.uid;
    const prefs = readEFTrackerPreferences();
    const cached = getCachedBinding(bindingUid).value;
    const bindingVersion = cached?.provider === accountMode && cached.serverId === role.serverId && cached.roleId === role.roleId &&
        isBindingVersion(cached.bindingVersion)
        ? cached.bindingVersion
        : undefined;
    const next: EFTrackerConf = {
        enabled: true,
        locatorSync: true,
        baseUrl: accountMode,
        roleId: role.roleId,
        serverId: role.serverId,
        bindingUid,
        bindingVersion,
        ...prefs,
        scope: prefs.scope?.length ? prefs.scope : ['balanced'],
    };
    saveEFTrackerConf(next);
    useLocatorStore.getState().setViewMode('tracking');
};

export const matchesSharedBindingStatus = (
    uid: string | undefined,
    cachedBefore: EFBindingSummary | null,
    binding: EFBindingSummary,
): boolean => {
    const latest = getBindingSummaryKey(getCachedBinding(uid).value);
    if (latest === getBindingSummaryKey(cachedBefore) || latest !== getBindingSummaryKey(binding)) return false;
    const tracker = readEFTrackerConf();
    const expected = binding.enabled && !isVersionedEFBinding(binding)
        ? tracker
        : trackerConfForBinding(binding, tracker, uid);
    return getEFTrackerBindingKey(tracker, 0) === getEFTrackerBindingKey(expected, 0);
};

let activation = 0;
let activationController: AbortController | null = null;

export const enableSession = async (
    isOwnerCurrent: () => boolean = () => true,
    signal?: AbortSignal,
    onUnconfirmedOptOut?: () => void,
): Promise<boolean | undefined> => {
    if (signal?.aborted || !isOwnerCurrent()) return undefined;
    const { sessionUser, sessionOwnerVersion } = useAuthStore.getState();
    const uid = sessionUser?.uid;
    const request = ++activation;
    activationController?.abort();
    const controller = new AbortController();
    activationController = controller;
    const isSessionCurrent = () => {
        const state = useAuthStore.getState();
        return state.sessionOwnerVersion === sessionOwnerVersion && state.sessionUser?.uid === uid;
    };
    const isCurrent = () => !controller.signal.aborted && request === activation && isSessionCurrent() && isOwnerCurrent();
    const abort = () => { controller.abort(); };
    signal?.addEventListener('abort', abort, { once: true });
    const unsubscribe = useAuthStore.subscribe(() => {
        if (!isSessionCurrent()) abort();
    });
    try {
        const cached = getCachedBinding(uid);
        const current = readEFTrackerConf();
        const ownedVersion = current?.bindingUid === uid ? current?.bindingVersion : undefined;
        let binding: EFBindingSummary;
        if (cached.hit && isVersionedEFBinding(cached.value) && !isOlderBindingVersion(cached.value.bindingVersion, ownedVersion)) {
            binding = cached.value;
        } else {
            const isProjectionCurrent = captureBindingProjection(uid);
            ({ binding } = await loadBindingStatus(controller.signal));
            if (!isCurrent()) return undefined;
            if (isProjectionCurrent()) {
                if (uid && !setCachedBinding(uid, binding)) return undefined;
            } else if (!matchesSharedBindingStatus(uid, cached.value, binding)) {
                return undefined;
            }
        }

        if (!isCurrent()) return undefined;
        if (!binding.enabled) {
            syncTrackerConfBinding(binding);
            return false;
        }
        const next = trackerConfForBinding(binding, readEFTrackerConf(), uid);
        if (!next) return false;
        // Settings can start an opt-out while the binding lookup is in flight.
        // Leave tracking off until the user can verify or retry that choice.
        if (uid && getHeatmapSave(uid)?.enabled === false) {
            onUnconfirmedOptOut?.();
            return undefined;
        }
        saveEFTrackerConf({ ...next, enabled: true, locatorSync: true });
        useLocatorStore.getState().setViewMode('tracking');
        return true;
    } catch (error) {
        // Cancellation must not open the binding flow as an unbound result would.
        if (!isCurrent()) return undefined;
        throw error;
    } finally {
        unsubscribe();
        signal?.removeEventListener('abort', abort);
        if (activationController === controller) activationController = null;
    }
};

export const disableSession = (): void => {
    ++activation;
    activationController?.abort();
    activationController = null;
    const current = readEFTrackerConf();
    if (current) {
        saveEFTrackerConf({
            ...current,
            enabled: false,
            locatorSync: false,
        });
    }
    useLocatorStore.getState().setViewMode('off');
};

export const suspendSessionForSwitch = (): ((resume: boolean) => void) => {
    const { sessionUser, sessionOwnerVersion } = useAuthStore.getState();
    const config = readEFTrackerConf();
    const identity = getEFTrackerBindingKey(config, sessionOwnerVersion);
    const suspension = { binding: identity };
    useLocatorStore.setState({ suspension });
    return (resume) => {
        if (useLocatorStore.getState().suspension !== suspension) return;
        const state = useAuthStore.getState();
        const current = readEFTrackerConf();
        if (!resume && current?.enabled && state.sessionUser?.uid === sessionUser?.uid &&
            getEFTrackerBindingKey(current, state.sessionOwnerVersion) === identity) disableSession();
        useLocatorStore.setState({ suspension: null });
    };
};

export const currentMode = (): LocatorAccountMode =>
    inferLocatorAccountModeFromBaseUrl(readEFTrackerConf()?.baseUrl);
