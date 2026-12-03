import { BACKEND_CACHE_KEY, CACHED_BINDING_UPDATED_EVENT, getBindingSummaryKey, getCachedBinding, getStoredBindingKey } from '@/services/cache/backend';
import { getEFTrackerBindingKey, LOCATOR_CONFIG_KEY, LOCATOR_CONFIG_UPDATED_EVENT, readEFTrackerConf } from './config';

let bindingMutationRevision = 0;
let selectionRevision = 0;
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

const trackerIdentity = (raw?: string | null): string => {
    const config = readEFTrackerConf(raw);
    return JSON.stringify([config?.bindingUid, getEFTrackerBindingKey(config, 0)]);
};

const captureProjection = (uid: string | null | undefined, getRevision: () => number): (() => boolean) => {
    const revision = getRevision();
    const cached = getBindingSummaryKey(getCachedBinding(uid).value);
    const tracker = trackerIdentity();
    // The new storage value can be visible before its storage event is delivered.
    return () => revision === getRevision() && cached === getBindingSummaryKey(getCachedBinding(uid).value) &&
        tracker === trackerIdentity();
};

export const captureBindingProjection = (uid?: string | null): (() => boolean) =>
    captureProjection(uid, getBindingMutationRevision);

// A mutation invalidates reads at submission and settlement. Its own invalidations
// must not count as intervening changes to the selected binding.
export const captureBindingSelection = (uid?: string): (() => boolean) =>
    captureProjection(uid, () => selectionRevision);

if (typeof window !== 'undefined') {
    let lastCachedIdentity = getStoredBindingKey();
    let lastTrackerIdentity = trackerIdentity();
    const onSelection = () => {
        selectionRevision += 1;
        advanceBindingMutationRevision();
    };
    const onCache = () => {
        lastCachedIdentity = getStoredBindingKey();
        onSelection();
    };
    const onConfig = () => {
        const next = trackerIdentity();
        if (next === lastTrackerIdentity) return;
        lastTrackerIdentity = next;
        onSelection();
    };
    const onStorage = (event: StorageEvent) => {
        if (event.key !== BACKEND_CACHE_KEY && event.key !== LOCATOR_CONFIG_KEY && event.key !== null) return;
        const cached = getStoredBindingKey();
        const tracker = trackerIdentity();
        // Compare the event as well as live storage to catch changes that
        // have already been superseded by another write when this event runs.
        const changed = cached !== lastCachedIdentity || tracker !== lastTrackerIdentity ||
            (event.key === BACKEND_CACHE_KEY && getStoredBindingKey(event.oldValue) !== getStoredBindingKey(event.newValue)) ||
            (event.key === LOCATOR_CONFIG_KEY && trackerIdentity(event.oldValue) !== trackerIdentity(event.newValue));
        lastCachedIdentity = cached;
        lastTrackerIdentity = tracker;
        if (changed) onSelection();
    };
    window.addEventListener(CACHED_BINDING_UPDATED_EVENT, onCache);
    window.addEventListener(LOCATOR_CONFIG_UPDATED_EVENT, onConfig);
    window.addEventListener('storage', onStorage);
    import.meta.hot?.dispose(() => {
        window.removeEventListener(CACHED_BINDING_UPDATED_EVENT, onCache);
        window.removeEventListener(LOCATOR_CONFIG_UPDATED_EVENT, onConfig);
        window.removeEventListener('storage', onStorage);
    });
}
