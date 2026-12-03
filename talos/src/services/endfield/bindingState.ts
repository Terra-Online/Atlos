import { BACKEND_CACHE_KEY, CACHED_BINDING_UPDATED_EVENT, getBindingSummaryKey, getCachedBinding } from '@/services/cache/backend';
import { getEFTrackerBindingKey, LOCATOR_CONFIG_KEY, LOCATOR_CONFIG_UPDATED_EVENT, readEFTrackerConf } from './config';

let bindingMutationRevision = 0;
const listeners = new Set<() => void>();

export const getBindingMutationRevision = (): number => bindingMutationRevision;

export const advanceBindingMutationRevision = (): void => {
    bindingMutationRevision += 1;
    listeners.forEach((listener) => listener());
};

export const subscribeBindingChanges = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
};

const trackerIdentity = (): string => {
    const config = readEFTrackerConf();
    return JSON.stringify([config?.bindingUid, getEFTrackerBindingKey(config, 0)]);
};

export const captureBindingProjection = (uid?: string): (() => boolean) => {
    const revision = bindingMutationRevision;
    const cached = getBindingSummaryKey(getCachedBinding(uid).value);
    const tracker = trackerIdentity();
    // The new storage value can be visible before its storage event is delivered.
    return () => revision === bindingMutationRevision && cached === getBindingSummaryKey(getCachedBinding(uid).value) &&
        tracker === trackerIdentity();
};

if (typeof window !== 'undefined') {
    let lastTrackerIdentity = trackerIdentity();
    const onConfig = () => {
        const next = trackerIdentity();
        if (next === lastTrackerIdentity) return;
        lastTrackerIdentity = next;
        advanceBindingMutationRevision();
    };
    const onStorage = (event: StorageEvent) => {
        if (event.key !== BACKEND_CACHE_KEY && event.key !== LOCATOR_CONFIG_KEY && event.key !== null) return;
        lastTrackerIdentity = trackerIdentity();
        advanceBindingMutationRevision();
    };
    window.addEventListener(CACHED_BINDING_UPDATED_EVENT, advanceBindingMutationRevision);
    window.addEventListener(LOCATOR_CONFIG_UPDATED_EVENT, onConfig);
    window.addEventListener('storage', onStorage);
    import.meta.hot?.dispose(() => {
        window.removeEventListener(CACHED_BINDING_UPDATED_EVENT, advanceBindingMutationRevision);
        window.removeEventListener(LOCATOR_CONFIG_UPDATED_EVENT, onConfig);
        window.removeEventListener('storage', onStorage);
    });
}
