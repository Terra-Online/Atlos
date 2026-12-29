import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import { getCachedBinding } from '@/services/cache/backend';
import type { EFBindingSummary } from './backendClient';
import {
    clearEFTrackerBinding,
    isBindingVersion,
    isOlderBindingVersion,
    readEFTrackerConf,
    readEFTrackerPreferences,
    saveEFTrackerConf,
    type EFTrackerConf,
} from './config';

export const trackerConfForBinding = (binding: EFBindingSummary, config: EFTrackerConf | null, uid?: string): EFTrackerConf | null => {
    if (!binding.bound || !binding.roleId || binding.serverId === undefined) return null;
    const current = config && (!config.bindingUid || config.bindingUid === uid) ? config : null;
    const prefs = current ?? readEFTrackerPreferences();
    return {
        ...prefs,
        scope: prefs.scope ?? ['balanced'],
        enabled: binding.enabled && (current?.enabled ?? false),
        locatorSync: binding.enabled && (current?.locatorSync ?? false),
        baseUrl: binding.provider ?? current?.baseUrl ?? 'skport',
        roleId: binding.roleId,
        serverId: binding.serverId,
        bindingUid: uid,
        bindingVersion: isBindingVersion(binding.bindingVersion) ? binding.bindingVersion : undefined,
    };
};

export const syncTrackerConfBinding = (binding: EFBindingSummary): boolean => {
    const uid = useAuthStore.getState().sessionUser?.uid;
    const current = readEFTrackerConf();
    // Legacy tracker tuples have no OEM UID. Their versions cannot order a different user's binding.
    const ownedVersion = current?.bindingUid === uid ? current?.bindingVersion : undefined;
    if (binding.bound && (isOlderBindingVersion(binding.bindingVersion, ownedVersion) ||
        isOlderBindingVersion(binding.bindingVersion, getCachedBinding(uid).value?.bindingVersion))) return false;
    if (!binding.bound) clearEFTrackerBinding();
    else {
        const next = trackerConfForBinding(binding, current, uid);
        if (next && !(current?.baseUrl === next.baseUrl && current.roleId === next.roleId &&
            current.serverId === next.serverId && current.bindingUid === next.bindingUid && current.bindingVersion === next.bindingVersion &&
            current.enabled === next.enabled && current.locatorSync === next.locatorSync)) saveEFTrackerConf(next);
    }
    if (!binding.enabled) useLocatorStore.getState().setViewMode('off');
    return true;
};
