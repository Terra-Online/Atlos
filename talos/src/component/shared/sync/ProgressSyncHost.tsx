import { useCallback, useEffect, useRef, useState } from 'react';
import SyncConflictModal, { type SyncConflictChoice } from '@/component/shared/sync/conflict';
import { setProgressSyncRequestHandler } from '@/component/shared/sync/progressSyncController';
import { useAuthStore } from '@/store/auth';
import { useProgressSyncStore, type CloudProgress, type ProgressConflictState } from '@/store/progressSync';
import { useUserRecordStore } from '@/store/userRecord';
import { replacePointProgressFromExternal } from '@/store/history';
import { getProgressManifestPayload, getProgressMarkerIndex, type ProgressManifestPayload } from '@/services/progress';
import {
    fetchCloudProgress,
    ProgressSyncError,
    registerProgressManifest,
    syncCloudProgress,
    type ProgressSyncRequestPayload,
} from '@/services/progress';
import {
    acknowledgeRetainedPointIds,
    areLocalPointsSynced,
    arePointSetsEqual,
    buildPointPatch,
    getUnacknowledgedRetainedPointIds,
    normalizePointIds,
    splitByKnownPointIds,
} from '@/services/progress/pointState';

const MAX_DIRTY_MS = 60_000;
const COUNT_FLUSH_THRESHOLD = 10;
const PENDING_MUTATION_STORAGE_PREFIX = 'talos-progress-pending-mutation:';

type SyncReason = 'startup' | 'auto' | 'manual' | 'visibility' | 'online' | 'conflict';
type ProgressBase = Pick<CloudProgress, 'revision' | 'markerIndexHash' | 'pointIds' | 'retainedPointIds'>;
type PendingProgressMutation = {
    uid: string;
    payload: ProgressSyncRequestPayload;
    pointIds: string[];
};
type SyncNow = (
    reason: SyncReason,
    options?: { keepalive?: boolean; forceBase?: ProgressBase; pointIds?: string[]; updatedAt?: number },
) => Promise<void>;

const assertCurrent = (current: () => boolean): void => {
    if (!current()) throw new DOMException('Progress synchronization cancelled', 'AbortError');
};

const pendingMutationStorageKey = (uid: string): string => `${PENDING_MUTATION_STORAGE_PREFIX}${uid}`;

const readPendingMutation = (uid: string): PendingProgressMutation | null => {
    if (typeof window === 'undefined') return null;
    try {
        const parsed = JSON.parse(window.localStorage.getItem(pendingMutationStorageKey(uid)) ?? 'null') as Partial<PendingProgressMutation> | null;
        if (
            !parsed
            || parsed.uid !== uid
            || !parsed.payload
            || typeof parsed.payload.clientMutationId !== 'string'
            || typeof parsed.payload.markerIndexHash !== 'string'
            || !Array.isArray(parsed.pointIds)
        ) {
            return null;
        }
        return parsed as PendingProgressMutation;
    } catch {
        return null;
    }
};

const persistPendingMutation = (uid: string, pending: PendingProgressMutation | null): void => {
    if (typeof window === 'undefined') return;
    try {
        if (pending) {
            window.localStorage.setItem(pendingMutationStorageKey(pending.uid), JSON.stringify(pending));
        } else {
            window.localStorage.removeItem(pendingMutationStorageKey(uid));
        }
    } catch {
        // The in-memory copy still provides idempotency for the current page session.
    }
};

const isRemoteEmpty = (progress: CloudProgress): boolean =>
    !progress.revision && progress.pointIds.length === 0;

const mergeVisibleWithLocalUnknown = (
    visiblePointIds: string[],
    localPointIds: string[],
    knownPointIds: Set<string>,
): string[] => {
    const localUnknownPointIds = splitByKnownPointIds(localPointIds, knownPointIds).unknown;
    return normalizePointIds([...visiblePointIds, ...localUnknownPointIds]);
};

const countPointDelta = (before: string[], after: string[]): number => {
    const patch = buildPointPatch(before, after);
    return patch.setPointIds.length + patch.clearPointIds.length;
};

const buildMutationId = (): string => (
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`
);

const ProgressSyncHost = () => {
    const sessionUser = useAuthStore((state) => state.sessionUser);
    const sessionVersion = useAuthStore((state) => state.sessionVersion);
    const baseline = useProgressSyncStore((state) => state.baseline);
    const baselineUid = useProgressSyncStore((state) => state.baselineUid);
    const conflict = useProgressSyncStore((state) => state.conflict);
    const setStatus = useProgressSyncStore((state) => state.setStatus);
    const setBaseline = useProgressSyncStore((state) => state.setBaseline);
    const setCounts = useProgressSyncStore((state) => state.setCounts);
    const setError = useProgressSyncStore((state) => state.setError);
    const setConflict = useProgressSyncStore((state) => state.setConflict);

    const maxTimerRef = useRef<number | null>(null);
    const inFlightRef = useRef<object | null>(null);
    const mountedRef = useRef(false);
    const lifetimeRef = useRef(0);
    const rerunRequestedRef = useRef(false);
    const syncNowRef = useRef<SyncNow>(async () => {});
    const suppressLocalChangeRef = useRef(false);
    const dirtyCountRef = useRef(0);
    const keepEmptyLocal = useRef(false);
    const baselineRef = useRef<ProgressBase | null>(baselineUid === sessionUser?.uid ? baseline : null);
    const manifestRef = useRef<ProgressManifestPayload | null>(null);
    const knownPointIdsRef = useRef<Set<string>>(new Set());
    const sessionUidRef = useRef(sessionUser?.uid ?? null);
    const sessionVersionRef = useRef(sessionVersion);
    const pendingMutationRef = useRef<PendingProgressMutation | null>(null);
    const [renderedConflict, setRenderedConflict] = useState<ProgressConflictState | null>(conflict);
    const [conflictOpen, setConflictOpen] = useState(Boolean(conflict));

    useEffect(() => {
        baselineRef.current = baselineUid === sessionUser?.uid ? baseline : null;
    }, [baseline, baselineUid, sessionUser?.uid]);

    useEffect(() => {
        if (conflict) setRenderedConflict(conflict);
        setConflictOpen(Boolean(conflict));
    }, [conflict]);

    const clearTimers = useCallback(() => {
        if (maxTimerRef.current !== null) {
            window.clearTimeout(maxTimerRef.current);
            maxTimerRef.current = null;
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        lifetimeRef.current += 1;
        return () => {
            mountedRef.current = false;
            lifetimeRef.current += 1;
            inFlightRef.current = null;
            rerunRequestedRef.current = false;
            clearTimers();
        };
    }, [clearTimers]);

    useEffect(() => {
        const uid = sessionUser?.uid ?? null;
        if (sessionUidRef.current !== uid || sessionVersionRef.current !== sessionVersion) {
            clearTimers();
            inFlightRef.current = null;
            rerunRequestedRef.current = false;
            dirtyCountRef.current = 0;
        }
        if (sessionUidRef.current !== uid) {
            keepEmptyLocal.current = false;
            setConflict(null);
            setStatus('idle');
        }
        sessionUidRef.current = uid;
        sessionVersionRef.current = sessionVersion;
        pendingMutationRef.current = uid ? readPendingMutation(uid) : null;
    }, [clearTimers, sessionUser?.uid, sessionVersion, setConflict, setStatus]);

    const captureScope = useCallback(() => {
        const state = useAuthStore.getState();
        const uid = state.sessionUser?.uid ?? null;
        const version = state.sessionVersion;
        const lifetime = lifetimeRef.current;
        return {
            uid,
            current: () => {
                const now = useAuthStore.getState();
                return mountedRef.current && lifetimeRef.current === lifetime
                    && now.sessionVersion === version && (now.sessionUser?.uid ?? null) === uid;
            },
        };
    }, []);

    const ensureManifest = useCallback(async (current: () => boolean, priorReadHash?: string): Promise<ProgressManifestPayload> => {
        assertCurrent(current);
        const markerIndex = await getProgressMarkerIndex();
        assertCurrent(current);
        knownPointIdsRef.current = new Set(markerIndex.pointIds);
        const manifest = await getProgressManifestPayload();
        assertCurrent(current);
        if (manifestRef.current?.markerIndexHash !== manifest.markerIndexHash && priorReadHash !== manifest.markerIndexHash) {
            await registerProgressManifest(manifest);
            assertCurrent(current);
            manifestRef.current = manifest;
        }
        return manifest;
    }, []);

    const withManifestRetry = useCallback(async <T,>(
        manifest: ProgressManifestPayload,
        operation: () => Promise<T>,
        current: () => boolean,
    ): Promise<T> => {
        assertCurrent(current);
        try {
            return await operation();
        } catch (error) {
            assertCurrent(current);
            if (!(error instanceof ProgressSyncError) || error.code !== 'PROGRESS_MANIFEST_NOT_REGISTERED') {
                throw error;
            }
            await registerProgressManifest(manifest);
            assertCurrent(current);
            manifestRef.current = manifest;
            return operation();
        }
    }, []);

    const applyRemotePoints = useCallback((progress: CloudProgress) => {
        const remotePointIds = splitByKnownPointIds(progress.pointIds, knownPointIdsRef.current).known;
        const nextLocalPointIds = mergeVisibleWithLocalUnknown(
            remotePointIds,
            useUserRecordStore.getState().activePoints,
            knownPointIdsRef.current,
        );
        suppressLocalChangeRef.current = true;
        replacePointProgressFromExternal(nextLocalPointIds, undefined, 'cloud');
        queueMicrotask(() => {
            suppressLocalChangeRef.current = false;
        });
        setCounts({ localPointCount: remotePointIds.length, remotePointCount: remotePointIds.length });
        const applied = { ...progress, pointIds: remotePointIds };
        baselineRef.current = applied;
        setBaseline(applied, sessionUidRef.current);
        setStatus('synced');
        setError(null);
    }, [setBaseline, setCounts, setError, setStatus]);

    const openConflict = useCallback((
        localPointIds: string[],
        remoteProgress: CloudProgress,
    ) => {
        rerunRequestedRef.current = false;
        clearTimers();
        const remotePointIds = splitByKnownPointIds(remoteProgress.pointIds, knownPointIdsRef.current).known;
        setCounts({ localPointCount: localPointIds.length, remotePointCount: remotePointIds.length });
        setConflict({
            localPointIds,
            remotePointIds,
            localUpdatedAt: useUserRecordStore.getState().updatedAt,
            remoteUpdatedAt: remoteProgress.updatedAt,
            remoteProgress: { ...remoteProgress, pointIds: remotePointIds },
        });
    }, [clearTimers, setConflict, setCounts]);

    const syncNow: SyncNow = useCallback(async (
        reason: SyncReason,
        options = {},
    ) => {
        const { uid, current } = captureScope();
        if (!uid || !current() || useProgressSyncStore.getState().conflict) return;
        if (keepEmptyLocal.current && reason !== 'manual') return;
        keepEmptyLocal.current = false;
        if (inFlightRef.current) {
            rerunRequestedRef.current = true;
            return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false && !options.keepalive) {
            setStatus('offline');
            return;
        }

        const owner = {};
        inFlightRef.current = owner;
        setStatus('syncing');
        setError(null);

        try {
            const manifest = await ensureManifest(current);
            if (!current()) return;
            const localState = useUserRecordStore.getState();
            const knownPointIds = knownPointIdsRef.current;
            const localPointIds = normalizePointIds(options.pointIds ?? localState.activePoints);
            const { known: activePoints, unknown: retainedLocalPointIds } = splitByKnownPointIds(localPointIds, knownPointIds);
            let base = options.forceBase ?? (useProgressSyncStore.getState().baselineUid === uid ? baselineRef.current : null);
            const pendingMutation = pendingMutationRef.current;

            if (pendingMutation && pendingMutation.uid === uid) {
                // An older client may have queued a reset before it went offline.
                // Read back the actual cloud state instead of replaying that deletion.
                const reset = !pendingMutation.pointIds.length && pendingMutation.payload.clearPointIds?.length;
                if (!reset && pendingMutation.payload.markerIndexHash === manifest.markerIndexHash) {
                    const pendingResponse = await withManifestRetry(
                        manifest,
                        () => syncCloudProgress(pendingMutation.payload),
                        current,
                    );
                    if (!current()) return;
                    const acknowledgedProgress = {
                        ...pendingResponse.progress,
                        pointIds: pendingMutation.pointIds,
                        retainedPointIds: acknowledgeRetainedPointIds(
                            pendingResponse.progress.retainedPointIds,
                            base?.retainedPointIds ?? [],
                            splitByKnownPointIds(pendingMutation.payload.setPointIds, knownPointIds).unknown,
                        ),
                    };
                    pendingMutationRef.current = null;
                    persistPendingMutation(pendingMutation.uid, null);
                    setBaseline(acknowledgedProgress, uid);
                    baselineRef.current = acknowledgedProgress;
                    base = acknowledgedProgress;
                } else {
                    pendingMutationRef.current = null;
                    persistPendingMutation(pendingMutation.uid, null);
                    base = null;
                }
            }

            if (!base || (!activePoints.length && base.pointIds.length)) {
                const { progress: remoteProgress } = await withManifestRetry(
                    manifest,
                    () => fetchCloudProgress(manifest.markerIndexHash),
                    current,
                );
                if (!current()) return;
                const remote = { ...remoteProgress, pointIds: splitByKnownPointIds(remoteProgress.pointIds, knownPointIds).known };
                if (!arePointSetsEqual(remote.pointIds, activePoints)) {
                    openConflict(activePoints, remote);
                    return;
                }
                setBaseline(remote, uid);
                baselineRef.current = remote;
                base = remote;
            }

            const basePointIds = splitByKnownPointIds(base.pointIds, knownPointIds).known;
            const markerIndexChanged = Boolean(base.markerIndexHash && base.markerIndexHash !== manifest.markerIndexHash);
            const unacknowledgedPointIds = getUnacknowledgedRetainedPointIds(retainedLocalPointIds, base.retainedPointIds);

            if (
                arePointSetsEqual(basePointIds, activePoints)
                && unacknowledgedPointIds.length === 0
                && !markerIndexChanged
                && (reason === 'visibility' || reason === 'online' || reason === 'manual')
            ) {
                setCounts({ localPointCount: activePoints.length, remotePointCount: activePoints.length });
                setStatus('synced');
                dirtyCountRef.current = 0;
                clearTimers();
                return;
            }

            const patch = buildPointPatch(basePointIds, activePoints);
            const setPointIds = normalizePointIds([...patch.setPointIds, ...unacknowledgedPointIds]);
            if (setPointIds.length === 0 && patch.clearPointIds.length === 0 && !markerIndexChanged) {
                setStatus('synced');
                dirtyCountRef.current = 0;
                clearTimers();
                return;
            }

            const syncPayload: ProgressSyncRequestPayload = {
                source: reason === 'conflict' ? 'overwrite' : localState.importedPoints ? 'import'
                    : options.keepalive ? 'exit' : reason === 'manual' ? 'manual' : 'auto',
                baseRevision: base.revision,
                setPointIds,
                clearPointIds: patch.clearPointIds,
                clientMutationId: buildMutationId(),
                markerIndexHash: manifest.markerIndexHash,
                updatedAt: options.updatedAt ?? localState.updatedAt,
            };
            const pending: PendingProgressMutation = {
                uid,
                payload: syncPayload,
                pointIds: activePoints,
            };
            pendingMutationRef.current = pending;
            persistPendingMutation(pending.uid, pending);
            const response = await withManifestRetry(
                manifest,
                () => syncCloudProgress(syncPayload, { keepalive: options.keepalive }),
                current,
            );
            if (!current()) return;
            pendingMutationRef.current = null;
            persistPendingMutation(pending.uid, null);

            const nextProgress = {
                ...response.progress,
                pointIds: activePoints,
                retainedPointIds: acknowledgeRetainedPointIds(
                    response.progress.retainedPointIds,
                    base.retainedPointIds ?? [],
                    unacknowledgedPointIds,
                ),
            };
            setBaseline(nextProgress, uid);
            baselineRef.current = nextProgress;
            setCounts({ localPointCount: activePoints.length, remotePointCount: nextProgress.pointIds.length });
            const localStillMatches = areLocalPointsSynced(useUserRecordStore.getState().activePoints, nextProgress);
            setStatus(localStillMatches ? 'synced' : 'dirty');
            if (!localStillMatches) rerunRequestedRef.current = true;
            setError(null);
            dirtyCountRef.current = 0;
            clearTimers();
            void reason;
        } catch (error) {
            if (!current()) return;
            if (error instanceof ProgressSyncError && error.status === 409 && error.current) {
                const pendingAtConflict = pendingMutationRef.current;
                pendingMutationRef.current = null;
                if (pendingAtConflict?.uid) persistPendingMutation(pendingAtConflict.uid, null);
                const local = splitByKnownPointIds(
                    useUserRecordStore.getState().activePoints,
                    knownPointIdsRef.current,
                );
                const remote = {
                    ...error.current,
                    pointIds: splitByKnownPointIds(error.current.pointIds, knownPointIdsRef.current).known,
                };
                const remoteMatchesLocal = arePointSetsEqual(local.known, remote.pointIds);
                const remoteAcknowledgesPending = pendingAtConflict?.uid === uid
                    && arePointSetsEqual(pendingAtConflict.pointIds, remote.pointIds);
                if (remoteMatchesLocal || remoteAcknowledgesPending) {
                    setBaseline(remote, uid);
                    baselineRef.current = remote;
                    setCounts({ localPointCount: local.known.length, remotePointCount: remote.pointIds.length });
                    setStatus('synced');
                    setError(null);
                    dirtyCountRef.current = 0;
                    clearTimers();
                    rerunRequestedRef.current = !remoteMatchesLocal
                        || getUnacknowledgedRetainedPointIds(local.unknown, remote.retainedPointIds).length > 0;
                    if (rerunRequestedRef.current) setStatus('dirty');
                    return;
                }
                openConflict(local.known, remote);
                return;
            }
            if (error instanceof ProgressSyncError && error.code === 'IDEMPOTENCY_KEY_REUSED') {
                const pendingUid = pendingMutationRef.current?.uid;
                pendingMutationRef.current = null;
                if (pendingUid) persistPendingMutation(pendingUid, null);
            }

            setStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error');
            setError(error instanceof Error ? error.message : String(error));
        } finally {
            // A delegated/new-session request owns its own lock. A stale
            // completion must neither release that lock nor queue more work.
            if (inFlightRef.current === owner) {
                inFlightRef.current = null;
                if (current() && rerunRequestedRef.current) {
                    rerunRequestedRef.current = false;
                    queueMicrotask(() => { if (current()) void syncNowRef.current('auto'); });
                }
            }
        }
    }, [captureScope, clearTimers, ensureManifest, openConflict, setBaseline, setCounts, setError, setStatus, withManifestRetry]);
    syncNowRef.current = syncNow;

    const checkRemoteAndReconcile = useCallback(async () => {
        const { uid, current } = captureScope();
        if (!uid || !current() || keepEmptyLocal.current) return;
        if (inFlightRef.current) {
            rerunRequestedRef.current = true;
            return;
        }
        const owner = {};
        inFlightRef.current = owner;
        setStatus('checking');
        setError(null);

        try {
            if (pendingMutationRef.current?.uid === uid) {
                inFlightRef.current = null;
                await syncNow('startup');
                return;
            }
            // A matching account baseline lets the state read confirm registration.
            // Writes without a successful read still register first.
            const { baselineUid, baseline } = useProgressSyncStore.getState();
            const manifest = await ensureManifest(current, baselineUid === uid ? baseline?.markerIndexHash : undefined);
            if (!current()) return;
            const { progress: remoteProgress } = await withManifestRetry(
                manifest,
                () => fetchCloudProgress(manifest.markerIndexHash),
                current,
            );
            if (!current()) return;
            manifestRef.current = manifest;
            const knownPointIds = knownPointIdsRef.current;
            const remote = { ...remoteProgress, pointIds: splitByKnownPointIds(remoteProgress.pointIds, knownPointIds).known };
            const localStatePointIds = normalizePointIds(useUserRecordStore.getState().activePoints);
            const { known: localPointIds, unknown: retainedLocalPointIds } = splitByKnownPointIds(localStatePointIds, knownPointIds);
            setCounts({ localPointCount: localPointIds.length, remotePointCount: remote.pointIds.length });

            // Storage can disappear independently of the saved account baseline.
            // Preserve the other copy until the user chooses between the two.
            if ((!baselineRef.current && !arePointSetsEqual(localPointIds, remote.pointIds))
                || (!localPointIds.length && remote.pointIds.length)
                || (localPointIds.length && !remote.pointIds.length && remote.revision)) {
                openConflict(localPointIds, remote);
                return;
            }

            if (isRemoteEmpty(remote)) {
                setBaseline(remote, uid);
                baselineRef.current = remote;
                if (localPointIds.length > 0
                    || getUnacknowledgedRetainedPointIds(retainedLocalPointIds, remote.retainedPointIds).length > 0) {
                    inFlightRef.current = null;
                    await syncNow('startup', { forceBase: remote });
                    return;
                }
                setStatus('synced');
                return;
            }

            if (arePointSetsEqual(localPointIds, remote.pointIds)) {
                setBaseline(remote, uid);
                baselineRef.current = remote;
                if (
                    (remote.markerIndexHash && remote.markerIndexHash !== manifestRef.current?.markerIndexHash)
                    || getUnacknowledgedRetainedPointIds(retainedLocalPointIds, remote.retainedPointIds).length > 0
                ) {
                    inFlightRef.current = null;
                    await syncNow('startup', { forceBase: remote });
                    return;
                }
                setStatus('synced');
                return;
            }

            const currentBaseline = baselineRef.current;
            if (currentBaseline && arePointSetsEqual(localPointIds, splitByKnownPointIds(currentBaseline.pointIds, knownPointIds).known)) {
                applyRemotePoints(remote);
                return;
            }

            if (
                currentBaseline
                && (
                    remote.revision === currentBaseline.revision
                    || arePointSetsEqual(remote.pointIds, splitByKnownPointIds(currentBaseline.pointIds, knownPointIds).known)
                )
            ) {
                setBaseline(remote, uid);
                baselineRef.current = remote;
                inFlightRef.current = null;
                await syncNow('startup', { forceBase: remote });
                return;
            }

            openConflict(localPointIds, remote);
        } catch (error) {
            if (!current()) return;
            setStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error');
            setError(error instanceof Error ? error.message : String(error));
        } finally {
            if (inFlightRef.current === owner) {
                inFlightRef.current = null;
                if (current() && rerunRequestedRef.current) {
                    rerunRequestedRef.current = false;
                    queueMicrotask(() => { if (current()) void syncNowRef.current('auto'); });
                }
            }
        }
    }, [applyRemotePoints, captureScope, ensureManifest, openConflict, setBaseline, setCounts, setError, setStatus, syncNow, withManifestRetry]);

    const scheduleSync = useCallback((changedPoints: number) => {
        if (!sessionUidRef.current) return;
        if (suppressLocalChangeRef.current) return;
        if (changedPoints <= 0) return;
        keepEmptyLocal.current = false;
        const currentBaseline = baselineRef.current;
        if (!inFlightRef.current && !pendingMutationRef.current && currentBaseline
            && !useProgressSyncStore.getState().conflict
            && currentBaseline.markerIndexHash === manifestRef.current?.markerIndexHash
            && areLocalPointsSynced(useUserRecordStore.getState().activePoints, currentBaseline)) {
            dirtyCountRef.current = 0;
            clearTimers();
            setStatus('synced');
            setCounts({ localPointCount: currentBaseline.pointIds.length });
            return;
        }
        dirtyCountRef.current += changedPoints;
        setStatus('dirty');
        setCounts({
            localPointCount: splitByKnownPointIds(
                useUserRecordStore.getState().activePoints,
                knownPointIdsRef.current,
            ).known.length,
        });

        if (inFlightRef.current) {
            rerunRequestedRef.current = true;
            return;
        }

        if (dirtyCountRef.current >= COUNT_FLUSH_THRESHOLD) {
            clearTimers();
            void syncNow('auto');
            return;
        }

        if (maxTimerRef.current === null) {
            maxTimerRef.current = window.setTimeout(() => {
                maxTimerRef.current = null;
                void syncNow('auto');
            }, MAX_DIRTY_MS);
        }
    }, [clearTimers, setCounts, setStatus, syncNow]);

    useEffect(() => {
        if (!sessionUser?.uid) return;
        void checkRemoteAndReconcile();
        if (typeof BroadcastChannel === 'undefined') return;
        const channel = new BroadcastChannel('atlos-map-restore');
        channel.onmessage = ({ data }) => {
            if (data === sessionUser.uid) void checkRemoteAndReconcile();
        };
        return () => channel.close();
    }, [checkRemoteAndReconcile, sessionUser?.uid, sessionVersion]);

    useEffect(() => {
        const unsubscribe = useUserRecordStore.subscribe((state, prevState) => {
            if (state.activePoints === prevState.activePoints) return;
            scheduleSync(countPointDelta(prevState.activePoints, state.activePoints));
        });
        return unsubscribe;
    }, [scheduleSync]);

    useEffect(() => {
        setProgressSyncRequestHandler(async () => {
            await syncNow('manual');
        });
        return () => {
            setProgressSyncRequestHandler(null);
        };
    }, [syncNow]);

    useEffect(() => {
        const handleVisibility = () => {
            if (document.visibilityState === 'hidden') {
                void syncNow('visibility', { keepalive: true });
            } else if (document.visibilityState === 'visible') {
                void syncNow('visibility');
            }
        };
        const handlePageHide = () => {
            void syncNow('visibility', { keepalive: true });
        };
        const handleOnline = () => {
            void syncNow('online');
        };

        document.addEventListener('visibilitychange', handleVisibility);
        window.addEventListener('pagehide', handlePageHide);
        window.addEventListener('online', handleOnline);
        return () => {
            document.removeEventListener('visibilitychange', handleVisibility);
            window.removeEventListener('pagehide', handlePageHide);
            window.removeEventListener('online', handleOnline);
        };
    }, [syncNow]);

    const handleConflictResolve = useCallback((choice: SyncConflictChoice) => {
        const activeConflict = useProgressSyncStore.getState().conflict;
        if (!activeConflict || activeConflict !== renderedConflict) return;
        const remoteBase = activeConflict.remoteProgress;
        const knownPointIds = knownPointIdsRef.current;
        const { known: localVisible, unknown: localUnknownPointIds } = splitByKnownPointIds(
            useUserRecordStore.getState().activePoints,
            knownPointIds,
        );
        if (!arePointSetsEqual(localVisible, activeConflict.localPointIds)) {
            openConflict(localVisible, remoteBase);
            return;
        }
        const pointIds = choice === 'a'
            ? activeConflict.localPointIds
            : choice === 'b'
                ? activeConflict.remotePointIds
                : [...new Set([...activeConflict.localPointIds, ...activeConflict.remotePointIds])];

        if (choice === 'a' && !localVisible.length && activeConflict.remotePointIds.length) {
            // Keep this device empty without authorizing a cloud reset. The next
            // edit or manual sync must compare against a fresh remote snapshot.
            keepEmptyLocal.current = true;
            baselineRef.current = null;
            setBaseline(null);
            clearTimers();
            dirtyCountRef.current = 0;
            setConflict(null);
            setStatus('idle');
            return;
        }
        if (choice === 'b' && !pointIds.length && localVisible.length) return;
        if (choice === 'b') {
            applyRemotePoints(remoteBase);
            setConflict(null);
            return;
        }

        setBaseline(remoteBase, sessionUidRef.current);
        baselineRef.current = remoteBase;
        suppressLocalChangeRef.current = true;
        const resolvedPointIds = normalizePointIds([...pointIds, ...localUnknownPointIds]);
        replacePointProgressFromExternal(resolvedPointIds, undefined, 'cloud');
        const updatedAt = useUserRecordStore.getState().updatedAt;
        queueMicrotask(() => {
            suppressLocalChangeRef.current = false;
        });
        setConflict(null);
        void syncNow('conflict', {
            forceBase: remoteBase,
            pointIds: resolvedPointIds,
            updatedAt,
        });
    }, [applyRemotePoints, clearTimers, openConflict, renderedConflict, setBaseline, setConflict, setStatus, syncNow]);

    return renderedConflict ? (
        <SyncConflictModal
            open={conflictOpen}
            protectEmptySide
            sourceA={{
                side: 'local',
                updatedAt: renderedConflict.localUpdatedAt,
                pointIds: renderedConflict.localPointIds,
            }}
            sourceB={{
                side: 'remote',
                remoteSource: 'oemDb',
                updatedAt: renderedConflict.remoteUpdatedAt,
                pointIds: renderedConflict.remotePointIds,
            }}
            onClose={() => {
                // Dismissal is not consent to replace the cloud on the next edit.
                if (baselineUid === sessionUidRef.current && conflict &&
                    (!conflict.localPointIds.length || !conflict.remotePointIds.length)) {
                    baselineRef.current = null;
                    setBaseline(null);
                }
                setConflict(null);
            }}
            onAfterClose={() => setRenderedConflict(null)}
            onResolve={handleConflictResolve}
        />
    ) : null;
};

export default ProgressSyncHost;
