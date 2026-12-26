import { useEffect, useRef, useState } from 'react';
import type L from 'leaflet';
import type { bindPlanarLocator } from './planarLocator';
import { useAuthStore } from '@/store/auth';
import { openOemAuthModal } from '@/component/shared/account/authEvents';
import { getBindingSummaryKey, getCachedBinding, setCachedBinding } from '@/services/cache/backend';
import { locatorMovement, useLocatorStore, type LocatorConfirmation,
    type LocatorPosition } from '@/store/locator';
import {
    captureBindingProjection,
    EFBackendError,
    getEFBindingStatusFresh,
    getEFPosition,
    getEFTrackerBindingKey,
    invalidateBindingStatusMemoryCache,
    isBindingVersion,
    isEFAccountMismatch,
    isEFSessionError,
    isOlderBindingVersion,
    isVersionedEFBinding,
    openEFPositionSocket,
    seedBindingStatusMemoryCache,
    type EFBindingSummary,
    type EFPositionEnvelope,
    type EFPositionSocketMessage,
    type EFTrackerConf,
} from '@/services/endfield';
import type { PositionResponse } from '@/services/endfield';
import { convertEFPosition } from '@/services/endfield';
import {
    readEFTrackerConf,
    subscribeEFTrackerConf,
} from '@/services/endfield';
import { selectLocatorRecovery } from '@/pages/map/locatorRecovery';
import { disableSession, syncTrackerConfBinding } from '@/pages/locator/session';

type BindingProgress = {
    identity: string;
    verified: boolean;
    retriedMismatch: boolean;
};

const matchesBinding = (config: EFTrackerConf, binding: EFBindingSummary): boolean =>
    binding.bound && binding.enabled && binding.provider === config.baseUrl && binding.roleId === config.roleId &&
    binding.serverId === config.serverId && binding.bindingVersion === config.bindingVersion;

let positionSequence = 0;

const startTrackingIfOff = () => {
    const store = useLocatorStore.getState();
    if (store.viewMode === 'off') store.setViewMode('tracking');
};

const DEFAULT_LOCATOR_INTERVAL_MS = 1000;
const POSITION_UNAVAILABLE_RETRY_MS = 5000;
const EXPIRED_CREDENTIAL_RETRY_MS = 1000;
const MAX_POSITION_RETRIES = 3;
const LOCATOR_SOCKET_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
const LOCATOR_SOCKET_STEADY_RETRY_MS = 30_000;

type UpKind = 'expired' | 'notInGame' | 'policy';

const UP_KIND: Partial<Record<number, UpKind>> = {
    10000: 'expired',
    10002: 'expired',
    19001: 'notInGame',
    19002: 'policy',
};

const errInfo = (error: EFBackendError): {
    upstreamCode?: unknown;
    upstreamMessage?: unknown;
    upstreamStatus?: unknown;
} | undefined => {
    const details = error.details as {
        upstreamCode?: unknown;
        upstreamMessage?: unknown;
        upstreamStatus?: unknown;
    } | undefined;
    return details;
};

const errCode = (error: EFBackendError): number | null => {
    const details = errInfo(error);
    const code = Number(details?.upstreamCode);
    return Number.isFinite(code) ? code : null;
};

const errKind = (error: EFBackendError): UpKind | null => {
    const code = errCode(error);
    if (code !== null) return UP_KIND[code] ?? null;
    const status = Number(errInfo(error)?.upstreamStatus);
    return error.code === 'ENDFIELD_CREDENTIAL_REJECTED'
        || (error.code === 'ENDFIELD_POSITION_SOCKET_UNAVAILABLE' && (status === 401 || status === 403))
        ? 'expired'
        : null;
};

const showErr = (error: EFBackendError): void => {
    const code = errCode(error);
    if (code === null) {
        if (error.code === 'ENDFIELD_CREDENTIAL_REJECTED') {
            useLocatorStore.getState().showBanner('locator.errors.10002');
        }
        return;
    }

    if (UP_KIND[code]) {
        useLocatorStore.getState().showBanner(`locator.errors.${code}`);
    }
};

export function useLocator(planarMap: L.Map | undefined, positionOnly = false, bindPlanar?: typeof bindPlanarLocator): void {
    const map = positionOnly ? undefined : planarMap;
    const [configVersion, setConfigVersion] = useState(0);
    const ownerVersion = useAuthStore((state) => state.sessionOwnerVersion);
    const uid = useAuthStore((state) => state.sessionUser?.uid);
    const progressRef = useRef<BindingProgress | null>(null);
    const handoffRef = useRef<{ identity: string; response: EFPositionEnvelope } | null>(null);
    const stopSessionRef = useRef<(() => void) | null>(null);
    const trackerRunningRef = useRef(false);
    const sessionGenerationRef = useRef(0);
    const initialConnectionBannerShownRef = useRef(false);
    const synced = useRef<{ region: string | null; subregion: string | null }>({ region: null, subregion: null });
    const requestedConfirmations = useRef(new WeakSet<LocatorPosition>());
    useEffect(() => {
        const onConfigUpdated = (ownerChanged = false) => {
            sessionGenerationRef.current += 1;
            stopSessionRef.current?.();
            const config = readEFTrackerConf();
            const { sessionUser, sessionOwnerVersion } = useAuthStore.getState();
            const binding = config?.enabled && sessionUser && (!config.bindingUid || config.bindingUid === sessionUser.uid)
                ? getEFTrackerBindingKey(config, sessionOwnerVersion) : null;
            const store = useLocatorStore.getState();
            const next = store.suspension?.binding === binding ? null : binding;
            if (ownerChanged || store.positionBinding !== next) {
                store.resetForBindingSwitch(next);
                store.closeAuth();
                synced.current = { region: null, subregion: null };
            }
            if (ownerChanged || progressRef.current?.identity !== next) progressRef.current = null;
            if (ownerChanged || handoffRef.current?.identity !== next) handoffRef.current = null;
            setConfigVersion((v) => v + 1);
        };
        const unsubscribeAuth = useAuthStore.subscribe((state, previous) => {
            if (state.sessionOwnerVersion !== previous.sessionOwnerVersion || state.sessionUser?.uid !== previous.sessionUser?.uid) {
                onConfigUpdated(true);
            }
        });
        const unsubscribeSuspension = useLocatorStore.subscribe((state, previous) => {
            const before = previous.suspension?.binding;
            const after = state.suspension?.binding;
            if (before === after) return;
            const config = readEFTrackerConf();
            if (!config?.enabled) return;
            const binding = getEFTrackerBindingKey(config, useAuthStore.getState().sessionOwnerVersion);
            if (binding === before || binding === after) onConfigUpdated();
        });
        const unsubscribeConfig = subscribeEFTrackerConf(() => onConfigUpdated());
        return () => {
            unsubscribeAuth();
            unsubscribeSuspension();
            unsubscribeConfig();
        };
    }, []);

    useEffect(() => () => useLocatorStore.getState().setLastPosition(null), []);

    useEffect(() => {
        const config = readEFTrackerConf();
        if (!uid || !config?.enabled || (config.bindingUid && config.bindingUid !== uid)) {
            progressRef.current = null;
            handoffRef.current = null;
            initialConnectionBannerShownRef.current = false;
            const store = useLocatorStore.getState();
            if (store.positionBinding !== null) store.resetForBindingSwitch(null);
            if (store.bannerKey === 'locator.status.connecting') store.clearBanner();
            store.setViewMode('off');
            return;
        }
        const binding = getEFTrackerBindingKey(config, ownerVersion);
        const store = useLocatorStore.getState();
        if (store.suspension?.binding === binding) return;
        if (store.positionBinding !== binding) store.resetForBindingSwitch(binding);
        if ((!map && !positionOnly) || store.authOpen) return;

        let disposed = false;
        const sessionGeneration = ++sessionGenerationRef.current;
        const progress = progressRef.current?.identity === binding
            ? progressRef.current : { identity: binding, verified: false, retriedMismatch: false };
        progressRef.current = progress;
        let controller = new AbortController();
        let pollTimer: number | undefined;
        let socket: WebSocket | null = null;
        let socketTicket: string | null = null;
        let socketTicketIssuedAt = 0;
        let socketReconnectAttempt = 0;
        let pausedForPagehide = false;
        let reconcilingSuperseded = false;
        let stopConfirmation: (() => void) | undefined;
        const matchesLiveCache = (cached: EFBindingSummary | null): boolean => {
            if (!cached) return true;
            if (!cached.bound) return false;
            if (isBindingVersion(cached.bindingVersion) && isOlderBindingVersion(cached.bindingVersion, config.bindingVersion)) return true;
            if (!cached.enabled) return false;
            return (
                cached.provider === config.baseUrl &&
                cached.roleId === config.roleId &&
                cached.serverId === config.serverId &&
                (config.bindingVersion === undefined || cached.bindingVersion === config.bindingVersion)
            );
        };
        const isLiveBindingCurrent = (): boolean => {
            const live = readEFTrackerConf();
            if (!live?.enabled || (live.bindingUid && live.bindingUid !== uid)) return false;
            if (getEFTrackerBindingKey(live, ownerVersion) !== binding) return false;
            return matchesLiveCache(getCachedBinding(uid).value);
        };
        const isCurrentSession = () => !disposed && sessionGenerationRef.current === sessionGeneration
            && useAuthStore.getState().sessionOwnerVersion === ownerVersion && useAuthStore.getState().sessionUser?.uid === uid
            && useLocatorStore.getState().suspension?.binding !== binding;
        const isCurrentRequest = (signal: AbortSignal) => !signal.aborted && isCurrentSession();
        const rememberBinding = (next: EFBindingSummary): boolean => {
            if (!setCachedBinding(uid, next)) return false;
            seedBindingStatusMemoryCache(next);
            return true;
        };

        const showInitialConnectionBanner = () => {
            if (initialConnectionBannerShownRef.current) return;
            initialConnectionBannerShownRef.current = true;
            useLocatorStore.getState().showBanner('locator.status.connecting');
        };

        const clearInitialConnectionBanner = () => {
            const store = useLocatorStore.getState();
            if (store.bannerKey === 'locator.status.connecting') store.clearBanner();
        };

        const updateSocketTicket = (ticket: string | null | undefined) => {
            socketTicket = ticket ?? null;
            socketTicketIssuedAt = ticket ? Date.now() : 0;
        };

        const cleanupPolling = (reason = 'locator stopped') => {
            trackerRunningRef.current = false;
            controller.abort();
            window.clearTimeout(pollTimer);
            pollTimer = undefined;
            const previousSocket = socket;
            socket = null;
            updateSocketTicket(null);
            socketReconnectAttempt = 0;
            previousSocket?.close(1000, reason);
        };
        stopSessionRef.current = cleanupPolling;

        const onPageHide = () => {
            pausedForPagehide = true;
            cleanupPolling('page hidden');
            useLocatorStore.getState().setLastPosition(null);
        };

        const onPageShow = () => {
            if (!pausedForPagehide) return;
            pausedForPagehide = false;
            setConfigVersion((version) => version + 1);
        };

        const pauseForErr = (error: EFBackendError) => {
            showErr(error);
            cleanupPolling();
            useLocatorStore.getState().setLastPosition(null);
            startTrackingIfOff();
        };

        const onNotInGame = (error: EFBackendError) => {
            showErr(error);
            cleanupPolling();
            disableSession();
        };

        const planar = map && bindPlanar?.(map, config, synced.current, () => trackerRunningRef.current);
        const boot = () => {
            if (disposed) return;

            // A ticket or a reopened socket alone does not mean the game recovered.
            let rejectedReads = 0;
            let transientFailures = 0;
            const retryUnavailable = () => {
                if (++rejectedReads <= MAX_POSITION_RETRIES) return true;
                cleanupPolling();
                disableSession();
                useLocatorStore.getState().showBanner('locator.errors.19001');
                return false;
            };

            const applyPositionUpdate = (payload: PositionResponse['data']) => {
                if (!isCurrentSession()) return;
                if (payload?.isOnline === false) {
                    clearInitialConnectionBanner();
                    useLocatorStore.getState().setLastPosition(null);
                    return;
                }
                if (useLocatorStore.getState().confirmation) useLocatorStore.setState({ confirmation: null });

                const pos = payload?.pos;
                if (!pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) return;
                clearInitialConnectionBanner();

                const mapId = typeof payload.mapId === 'string' ? payload.mapId.trim().toLowerCase() : '';
                const levelId = typeof payload.levelId === 'string' ? payload.levelId.trim().toLowerCase() : '';
                const locator = convertEFPosition({ ...payload, mapId, levelId });
                if (!Number.isFinite(locator.mapZ) || !Number.isFinite(locator.mapX)) return;
                rejectedReads = 0;
                transientFailures = 0;
                const position: LocatorPosition = {
                    lat: locator.mapZ,
                    lng: locator.mapX,
                    gameX: pos.x,
                    gameY: pos.y,
                    gameZ: pos.z,
                    mapId,
                    levelId,
                    sequence: ++positionSequence,
                    receivedAtMs: performance.now(),
                    locatorProfile: locator.mode,
                    regionKey: locator.regionKey,
                    subregionKey: locator.subregionKey,
                };
                const { viewMode, detachAnchor, lastPosition } = useLocatorStore.getState();
                const changedScene = detachAnchor && position.regionKey &&
                    (position.levelId || position.mapId) !== (detachAnchor.levelId || detachAnchor.mapId);
                const changedDestination = detachAnchor && lastPosition && position.subregionKey &&
                    position.subregionKey !== detachAnchor.subregionKey && position.subregionKey === lastPosition.subregionKey &&
                    position.mapId === lastPosition.mapId && position.levelId === lastPosition.levelId;
                const resume = viewMode === 'detached' && config.centerOnPosition &&
                    ((!positionOnly && map) || changedScene || changedDestination ||
                        (detachAnchor && locatorMovement(detachAnchor, position)));
                const mode = resume ? 'tracking' : viewMode;
                useLocatorStore.getState().setLastPosition(position, mode);
                planar?.update(position, mode);
            };

            const stopForBinding = (next: EFBindingSummary | null) => {
                cleanupPolling();
                invalidateBindingStatusMemoryCache();
                if (setCachedBinding(uid, next)) syncTrackerConfBinding(next ?? { bound: false, enabled: false });
                else disableSession();
                useLocatorStore.getState().reqBind();
            };

            const stopForSiteSession = (error: unknown): boolean => {
                if (isEFAccountMismatch(error)) {
                    // Revalidation is pending. Stop this tab without overwriting
                    // tracker settings or binding data belonging to the other tab.
                    cleanupPolling();
                    useLocatorStore.getState().setViewMode('off');
                    useLocatorStore.getState().clearBanner();
                    return true;
                }
                if (!isEFSessionError(error)) return false;
                cleanupPolling();
                disableSession();
                useLocatorStore.getState().clearBanner();
                openOemAuthModal('login');
                return true;
            };

            const disableAfterMismatch = () => {
                cleanupPolling();
                invalidateBindingStatusMemoryCache();
                setCachedBinding(uid, null);
                disableSession();
                clearInitialConnectionBanner();
            };

            const reconcileBinding = (next: EFBindingSummary, response?: EFPositionEnvelope): boolean => {
                if (!isVersionedEFBinding(next) || !rememberBinding(next)) return false;
                const { provider, roleId, serverId, bindingVersion } = next;
                const identity = getEFTrackerBindingKey({ baseUrl: provider, roleId, serverId, bindingVersion }, ownerVersion);
                // Keep the recovery budget through the config event and let the new identity own the packet.
                progressRef.current = { identity, verified: true, retriedMismatch: progress.retriedMismatch };
                if (response) handoffRef.current = { identity, response };
                if (syncTrackerConfBinding(next)) return true;
                progressRef.current = progress;
                handoffRef.current = null;
                return false;
            };

            const applyFreshReconciliation = (next: EFBindingSummary, isProjectionCurrent: () => boolean) => {
                if (isProjectionCurrent()) {
                    if (!next.bound || !next.enabled) {
                        invalidateBindingStatusMemoryCache();
                        setCachedBinding(uid, next);
                        syncTrackerConfBinding(next);
                    } else if (isVersionedEFBinding(next)) {
                        rememberBinding(next);
                        syncTrackerConfBinding(next);
                    }
                } else if (getBindingSummaryKey(getCachedBinding(uid).value) === getBindingSummaryKey(next)) {
                    syncTrackerConfBinding(next);
                }
                setConfigVersion((version) => version + 1);
            };

            const reconcileFailedRestart = () => {
                const live = readEFTrackerConf();
                if (!live?.enabled || (live.bindingUid && live.bindingUid !== uid) || getEFTrackerBindingKey(live, ownerVersion) !== binding) {
                    setConfigVersion((version) => version + 1);
                    return;
                }
                clearInitialConnectionBanner();
                useLocatorStore.getState().setViewMode('off');
            };

            const reconcileSuperseded = async (): Promise<void> => {
                if (reconcilingSuperseded || !isCurrentSession()) return;
                reconcilingSuperseded = true;
                cleanupPolling('locator binding superseded');
                useLocatorStore.getState().setLastPosition(null);
                controller = new AbortController();
                const { signal } = controller;
                const isProjectionCurrent = captureBindingProjection(uid);
                try {
                    const { binding: next } = await getEFBindingStatusFresh(signal);
                    if (!isCurrentRequest(signal)) return;
                    applyFreshReconciliation(next, isProjectionCurrent);
                } catch (error) {
                    if (isCurrentRequest(signal) && !stopForSiteSession(error)) {
                        reconcileFailedRestart();
                    }
                } finally {
                    reconcilingSuperseded = false;
                }
            };

            const recoverMismatch = async (): Promise<void> => {
                if (!isLiveBindingCurrent()) {
                    void reconcileSuperseded();
                    return;
                }
                if (progress.retriedMismatch) {
                    disableAfterMismatch();
                    return;
                }
                progress.retriedMismatch = true;
                cleanupPolling('locator binding changed');
                useLocatorStore.getState().setLastPosition(null);
                controller = new AbortController();
                const { signal } = controller;
                const isProjectionCurrent = captureBindingProjection(uid);
                try {
                    const { binding: next } = await getEFBindingStatusFresh(signal);
                    if (!isCurrentRequest(signal)) return;
                    if (!isProjectionCurrent()) {
                        applyFreshReconciliation(next, isProjectionCurrent);
                    } else if (!next.bound || !next.enabled) {
                        stopForBinding(next);
                    } else if (matchesBinding(config, next) && rememberBinding(next)) {
                        progress.verified = true;
                        trackerRunningRef.current = true;
                        void pollOnce();
                    } else if (!reconcileBinding(next)) {
                        disableAfterMismatch();
                    }
                } catch (error) {
                    if (isCurrentRequest(signal) && !stopForSiteSession(error)) {
                        if (isLiveBindingCurrent()) disableAfterMismatch();
                        else reconcileFailedRestart();
                    }
                }
            };

            const onBindingError = (error: unknown): boolean => {
                if (stopForSiteSession(error)) return true;
                if (!(error instanceof EFBackendError)) return false;
                if (
                    error.code !== 'ENDFIELD_BINDING_NOT_FOUND'
                    && error.code !== 'ENDFIELD_BINDING_DISABLED'
                    && error.code !== 'ENDFIELD_BINDING_MISMATCH'
                ) return false;
                if (!isLiveBindingCurrent()) {
                    void reconcileSuperseded();
                    return true;
                }
                switch (error.code) {
                    case 'ENDFIELD_BINDING_NOT_FOUND':
                        stopForBinding({ bound: false, enabled: false });
                        return true;
                    case 'ENDFIELD_BINDING_DISABLED':
                        stopForBinding(null);
                        return true;
                    case 'ENDFIELD_BINDING_MISMATCH':
                        void recoverMismatch();
                        return true;
                    default:
                        return false;
                }
            };

            const acceptSnapshot = (response: EFPositionEnvelope, allowReconcile = false): boolean => {
                if (!isLiveBindingCurrent()) {
                    void reconcileSuperseded();
                    return false;
                }
                const next = response.binding;
                if (next && (!next.bound || !next.enabled)) {
                    stopForBinding(next);
                    return false;
                }
                if (!next || !matchesBinding(config, next)) {
                    if (!next || !allowReconcile || !reconcileBinding(next, response)) void recoverMismatch();
                    return false;
                }
                if (!progress.verified && !rememberBinding(next)) {
                    void recoverMismatch();
                    return false;
                }
                progress.verified = true;
                return true;
            };

            const onPolicy = async (error: EFBackendError) => {
                if (!isLiveBindingCurrent()) {
                    void reconcileSuperseded();
                    return;
                }
                pauseForErr(error);
                if (!progress.verified) {
                    controller = new AbortController();
                    const { signal } = controller;
                    const isProjectionCurrent = captureBindingProjection(uid);
                    try {
                        const { binding: next } = await getEFBindingStatusFresh(signal);
                        if (!isCurrentRequest(signal)) return;
                        if (!isProjectionCurrent()) {
                            applyFreshReconciliation(next, isProjectionCurrent);
                            return;
                        }
                        if (!next.bound || !next.enabled) {
                            stopForBinding(next);
                            return;
                        }
                        if (!reconcileBinding(next)) {
                            disableAfterMismatch();
                            return;
                        }
                    } catch (statusError) {
                        if (isCurrentRequest(signal) && !onBindingError(statusError)) {
                            if (isLiveBindingCurrent()) disableAfterMismatch();
                            else reconcileFailedRestart();
                        }
                        return;
                    }
                }
                useLocatorStore.getState().openAuth();
            };

            const onUpstream = (error: EFBackendError): boolean => {
                switch (errKind(error)) {
                    case 'expired': retryExpiredCredentials(error); return true;
                    case 'policy': void onPolicy(error); return true;
                    case 'notInGame': onNotInGame(error); return true;
                    default: return false;
                }
            };

            const positionRequest = (signal: AbortSignal, includeSocketTicket: boolean, unpinned = false): Promise<EFPositionEnvelope> =>
                getEFPosition({
                    includeBinding: true,
                    ...(includeSocketTicket ? { includeSocketTicket: true } : {}),
                    ...(unpinned ? {} : { expectedBindingVersion: config.bindingVersion }),
                    signal,
                });

            if (positionOnly) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const schedule = (intent: LocatorConfirmation | null) => {
                    clearTimeout(timer);
                    const packet = useLocatorStore.getState().lastPosition;
                    if (!intent || intent.binding !== binding || !packet || intent.sequence !== packet.sequence ||
                        requestedConfirmations.current.has(packet)) return;
                    const live = () => trackerRunningRef.current && isCurrentSession() &&
                        useLocatorStore.getState().confirmation === intent &&
                        useLocatorStore.getState().lastPosition === packet && intent.isLive();
                    const read = async (attempt: number) => {
                        if (!live()) return;
                        requestedConfirmations.current.add(packet);
                        const { signal } = controller;
                        try {
                            const response = await positionRequest(signal, false);
                            if (isCurrentRequest(signal) && live() && acceptSnapshot(response)) applyPositionUpdate(response.data);
                        } catch (error) {
                            if (!isCurrentRequest(signal) || !live()) return;
                            if (!isLiveBindingCurrent()) {
                                void reconcileSuperseded();
                                return;
                            }
                            if (onBindingError(error)) return;
                            if (error instanceof EFBackendError && onUpstream(error)) return;
                            const transient = !(error instanceof EFBackendError) || error.status >= 500 ||
                                error.code === 'ENDFIELD_POSITION_UNAVAILABLE';
                            if (transient && attempt < 3) {
                                timer = setTimeout(() => void read(attempt + 1), 1000 * 2 ** attempt);
                            }
                        }
                    };
                    timer = setTimeout(() => void read(0), Math.max(0, packet.receivedAtMs + 2750 - performance.now()));
                };
                const unsubscribe = useLocatorStore.subscribe((state, previous) => {
                    if (state.confirmation !== previous.confirmation) schedule(state.confirmation);
                });
                stopConfirmation = () => { clearTimeout(timer); unsubscribe(); };
                schedule(useLocatorStore.getState().confirmation);
            }

            const scheduleNextPoll = (delayMs: number) => {
                if (!trackerRunningRef.current || !isCurrentSession()) return;
                window.clearTimeout(pollTimer);
                pollTimer = window.setTimeout(() => {
                    pollTimer = undefined;
                    void pollOnce();
                }, delayMs);
            };

            const scheduleSocketReconnect = (delayMs: number) => {
                if (!trackerRunningRef.current || !isCurrentSession()) return;
                window.clearTimeout(pollTimer);
                pollTimer = window.setTimeout(() => {
                    pollTimer = undefined;
                    startPositionSocket();
                }, delayMs);
            };

            const retryExpiredCredentials = (error: EFBackendError) => {
                showErr(error);
                cleanupPolling();
                useLocatorStore.getState().setLastPosition(null);
                if (errCode(error) === 10002 || ++rejectedReads > MAX_POSITION_RETRIES) {
                    disableSession();
                    return;
                }
                controller = new AbortController();
                trackerRunningRef.current = true;
                scheduleNextPoll(EXPIRED_CREDENTIAL_RETRY_MS * rejectedReads);
            };

            const pollOnce = async (initial = false, handoff?: EFPositionEnvelope): Promise<void> => {
                if (!trackerRunningRef.current || !isCurrentSession()) return;
                const { signal } = controller;
                const unpinned = initial && !progress.verified && !progress.retriedMismatch;
                try {
                    const response = handoff ?? await positionRequest(signal, true, unpinned);
                    if (!isCurrentRequest(signal) || !acceptSnapshot(response, unpinned)) return;
                    transientFailures = 0;
                    updateSocketTicket(response.socketTicket);
                    startTrackingIfOff();
                    applyPositionUpdate(response.data);
                    if (response.data.isOnline === false && !initial) {
                        scheduleNextPoll((config.intervalMs ?? DEFAULT_LOCATOR_INTERVAL_MS) * 3);
                        return;
                    }
                    startPositionSocket();
                } catch (error) {
                    if (!isCurrentRequest(signal)) return;
                    if (!isLiveBindingCurrent()) {
                        void reconcileSuperseded();
                        return;
                    }
                    if (onBindingError(error)) return;
                    if (error instanceof EFBackendError && onUpstream(error)) return;
                    if (error instanceof EFBackendError && error.status < 500) {
                        if (error.code !== 'ENDFIELD_POSITION_UNAVAILABLE') {
                            cleanupPolling();
                            disableSession();
                            return;
                        }
                        if (!retryUnavailable()) return;
                        startTrackingIfOff();
                        scheduleNextPoll(POSITION_UNAVAILABLE_RETRY_MS * rejectedReads);
                        return;
                    }
                    startTrackingIfOff();
                    scheduleNextPoll(Math.min(LOCATOR_SOCKET_STEADY_RETRY_MS,
                        POSITION_UNAVAILABLE_RETRY_MS * ++transientFailures));
                }
            };

            const startPositionSocket = () => {
                if (!isCurrentSession() || !trackerRunningRef.current || socket) return;
                if (typeof WebSocket === 'undefined' || !socketTicket) {
                    scheduleNextPoll(config.intervalMs ?? DEFAULT_LOCATOR_INTERVAL_MS);
                    return;
                }

                let sawPosition = false;
                let ticketRejected = false;
                let opened = false;
                const connection = openEFPositionSocket({ includeBinding: true, socketTicket });
                socket = connection;
                connection.addEventListener('open', () => { opened = true; });

                connection.addEventListener('message', (event) => {
                    if (!isCurrentSession() || socket !== connection) return;
                    try {
                        const message = JSON.parse(String(event.data)) as EFPositionSocketMessage;
                        if (message.type === 'status') {
                            return;
                        }
                        if (message.type === 'position') {
                            if (!isLiveBindingCurrent()) {
                                void reconcileSuperseded();
                                return;
                            }
                            if (message.binding && !matchesBinding(config, message.binding)) {
                                void recoverMismatch();
                                return;
                            }
                            if (message.binding) progress.retriedMismatch = false;
                            sawPosition = true;
                            socketReconnectAttempt = 0;
                            applyPositionUpdate(message.data);
                            return;
                        }

                        if (message.type === 'error') {
                            if (!isLiveBindingCurrent()) {
                                void reconcileSuperseded();
                                return;
                            }
                            const error = new EFBackendError(message.error.message || message.error.code || 'Locator stream error.', {
                                status: message.error.status ?? 500,
                                code: message.error.code ?? 'LOCATOR_STREAM_ERROR',
                                details: message.error.details,
                            });
                            if (error.code === 'LOCATOR_SOCKET_TICKET_INVALID') {
                                ticketRejected = true;
                                updateSocketTicket(null);
                                connection.close(1000, 'locator ticket refresh');
                                return;
                            }
                            if (onBindingError(error)) return;
                            if (onUpstream(error)) return;
                            if (error.code === 'ENDFIELD_POSITION_UNAVAILABLE' && error.status < 500) {
                                retryUnavailable();
                            }
                        }
                    } catch {
                        // Ignore malformed stream frames; the next valid frame will recover state.
                    }
                });

                connection.addEventListener('close', (event) => {
                    if (socket !== connection) return;
                    socket = null;
                    if (!isCurrentSession() || !trackerRunningRef.current) return;
                    if (event.code === 1008) {
                        ticketRejected = true;
                        updateSocketTicket(null);
                    }
                    if (sawPosition) socketReconnectAttempt = 0;

                    const attempt = socketReconnectAttempt++;
                    const delay = attempt < LOCATOR_SOCKET_RETRY_DELAYS_MS.length
                        ? LOCATOR_SOCKET_RETRY_DELAYS_MS[attempt]
                        : LOCATOR_SOCKET_STEADY_RETRY_MS;
                    if (selectLocatorRecovery({
                        ticket: socketTicket,
                        ticketIssuedAt: socketTicketIssuedAt,
                        ticketRejected,
                    }) === 'socket') {
                        scheduleSocketReconnect(delay);
                        return;
                    }
                    scheduleNextPoll(delay);
                });

                connection.addEventListener('error', () => {
                    if (!isCurrentSession() || socket !== connection) return;
                    // A failed upgrade cannot deliver a ticket error frame.
                    if (!opened && !sawPosition) {
                        ticketRejected = true;
                        updateSocketTicket(null);
                    }
                    connection.close();
                });
            };

            trackerRunningRef.current = true;
            showInitialConnectionBanner();
            const handoff = handoffRef.current;
            handoffRef.current = null;
            void pollOnce(true, handoff?.identity === binding ? handoff.response : undefined);
        };

        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);
        boot();

        return () => {
            disposed = true;
            if (sessionGenerationRef.current === sessionGeneration) {
                sessionGenerationRef.current += 1;
            }
            if (stopSessionRef.current === cleanupPolling) stopSessionRef.current = null;
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('pageshow', onPageShow);
            planar?.dispose();
            stopConfirmation?.();
            cleanupPolling('locator disposed');
        };
    }, [map, configVersion, positionOnly, uid, ownerVersion, bindPlanar]);
}
