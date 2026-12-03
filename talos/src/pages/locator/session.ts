import { useAuthStore } from '@/store/auth';
import {
    isBindingVersion,
    isVersionedEFBinding,
    readEFTrackerConf,
    saveEFTrackerConf,
    type EFBindingSummary,
    type EFRoleOption,
    type EFTrackerConf,
} from '@/services/endfield';
import { getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import {
    inferLocatorAccountModeFromBaseUrl,
    type LocatorAccountMode,
} from '@/pages/locator/endfieldHosts';
import { useLocatorStore } from '@/store/locator';
import { loadBindingStatus } from './bindingStatus';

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
    const current = readEFTrackerConf();
    const cached = getCachedBinding(useAuthStore.getState().sessionUser?.uid).value;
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
        bindingVersion,
        scope: current?.scope?.length ? current.scope : ['balanced'],
        trackPoints: current?.trackPoints ?? true,
        centerOnPosition: current?.centerOnPosition ?? false,
        intervalMs: current?.intervalMs,
    };
    saveEFTrackerConf(next);
    useLocatorStore.getState().setViewMode('tracking');
};

const bindingConfig = (binding: EFBindingSummary, current: EFTrackerConf | null): EFTrackerConf | null => {
    if (!binding.bound || !binding.roleId || binding.serverId === undefined) return null;
    return {
        ...(current ?? { enabled: false, locatorSync: false, scope: ['balanced'], trackPoints: true, centerOnPosition: false }),
        baseUrl: binding.provider ?? current?.baseUrl ?? 'skport',
        roleId: binding.roleId,
        serverId: binding.serverId,
        bindingVersion: isBindingVersion(binding.bindingVersion) ? binding.bindingVersion : undefined,
    };
};

export const syncTrackerConfBinding = (binding: EFBindingSummary): void => {
    const current = readEFTrackerConf();
    const next = bindingConfig(binding, current);
    if (!next || (current?.baseUrl === next.baseUrl && current.roleId === next.roleId &&
        current.serverId === next.serverId && current.bindingVersion === next.bindingVersion)) return;
    saveEFTrackerConf(next);
};

let activation = 0;
let activationController: AbortController | null = null;

export const enableSession = async (isOwnerCurrent: () => boolean = () => true, signal?: AbortSignal): Promise<boolean | undefined> => {
    if (signal?.aborted || !isOwnerCurrent()) return undefined;
    const { sessionUser, sessionVersion } = useAuthStore.getState();
    const uid = sessionUser?.uid;
    const request = ++activation;
    activationController?.abort();
    const controller = new AbortController();
    activationController = controller;
    const isSessionCurrent = () => {
        const state = useAuthStore.getState();
        return state.sessionVersion === sessionVersion && state.sessionUser?.uid === uid;
    };
    const isCurrent = () => !controller.signal.aborted && request === activation && isSessionCurrent() && isOwnerCurrent();
    const abort = () => { controller.abort(); };
    signal?.addEventListener('abort', abort, { once: true });
    const unsubscribe = useAuthStore.subscribe(() => {
        if (!isSessionCurrent()) abort();
    });
    try {
        const cached = getCachedBinding(uid);
        let binding: EFBindingSummary;
        if (cached.hit && isVersionedEFBinding(cached.value)) {
            binding = cached.value;
        } else {
            ({ binding } = await loadBindingStatus(controller.signal));
            if (!isCurrent()) return undefined;
            if (uid) setCachedBinding(uid, binding);
        }

        if (!isCurrent()) return undefined;
        const next = bindingConfig(binding, readEFTrackerConf());
        if (!binding.enabled || !next) return false;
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

export const currentMode = (): LocatorAccountMode =>
    inferLocatorAccountModeFromBaseUrl(readEFTrackerConf()?.baseUrl);
