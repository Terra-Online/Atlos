import { useEffect, useRef, useState } from 'react';
import type L from 'leaflet';
import type { bindPlanarLocator } from './planarLocator';
import { useAuthStore } from '@/store/auth';
import { locatorMovement, useLocatorStore, type LocatorConfirmation,
    type LocatorPosition } from '@/store/locator';
import {
    EFBackendError,
    getEFPosition,
    openEFPositionSocket,
    type EFPositionSocketMessage,
} from '@/services/endfield';
import type { PositionResponse } from '@/services/endfield';
import { convertEFPosition } from '@/services/endfield';
import {
    LOCATOR_CONFIG_UPDATED_EVENT,
    readEFTrackerConf,
    saveEFTrackerConf,
} from '@/services/endfield';
import { selectLocatorRecovery } from '@/pages/map/locatorRecovery';

type TrackerConfig = {
    enabled: boolean;
    baseUrl: string;
    roleId: string;
    serverId: number;
    locatorSync: boolean;
    centerOnPosition?: boolean;
    intervalMs?: number;
};

const parseTrackerConfig = (): TrackerConfig | null => {
    const parsed = readEFTrackerConf();
    if (!parsed || !parsed.enabled) return null;
    return parsed;
};

let positionSequence = 0;

const startTrackingIfOff = () => {
    const store = useLocatorStore.getState();
    if (store.viewMode === 'off') store.setViewMode('tracking');
};

const DEFAULT_LOCATOR_INTERVAL_MS = 1000;
const POSITION_UNAVAILABLE_RETRY_MS = 5000;
const EXPIRED_CREDENTIAL_RETRY_MS = 1000;
const LOCATOR_SOCKET_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;
const LOCATOR_SOCKET_STEADY_RETRY_MS = 30_000;

type UpKind = 'expired' | 'notInGame' | 'policy';

const UP_KIND: Partial<Record<number, UpKind>> = {
    10000: 'expired',
    10002: 'expired',
    19001: 'notInGame',
    19002: 'policy',
};

const disableLocatorSync = (): void => {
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
    const bindingRef = useRef<string>(undefined);
    const trackerRunningRef = useRef(false);
    const pollTimerRef = useRef<number | null>(null);
    const socketRef = useRef<WebSocket | null>(null);
    const socketTicketRef = useRef<string | null>(null);
    const socketTicketIssuedAtRef = useRef(0);
    const socketReconnectAttemptRef = useRef(0);
    const sessionGenerationRef = useRef(0);
    const initialConnectionBannerShownRef = useRef(false);
    const synced = useRef<{ region: string | null; subregion: string | null }>({ region: null, subregion: null });
    const requestedConfirmations = useRef(new WeakSet<LocatorPosition>());
    useEffect(() => {
        const onConfigUpdated = () => {
            sessionGenerationRef.current += 1;
            setConfigVersion((v) => v + 1);
        };

        window.addEventListener(LOCATOR_CONFIG_UPDATED_EVENT, onConfigUpdated as EventListener);
        return () => {
            window.removeEventListener(LOCATOR_CONFIG_UPDATED_EVENT, onConfigUpdated as EventListener);
        };
    }, []);

    useEffect(() => () => useLocatorStore.getState().setLastPosition(null), []);

    useEffect(() => {
        const config = parseTrackerConfig();
        if (!config) {
            bindingRef.current = undefined;
            initialConnectionBannerShownRef.current = false;
            const store = useLocatorStore.getState();
            if (store.bannerKey === 'locator.status.connecting') store.clearBanner();
            store.setViewMode('off');
            return;
        }
        const binding = JSON.stringify([ownerVersion, config.baseUrl, config.roleId, config.serverId]);
        const positionBinding = useLocatorStore.getState().positionBinding;
        if ((bindingRef.current !== undefined && bindingRef.current !== binding) ||
            (positionBinding !== null && positionBinding !== binding)) {
            useLocatorStore.getState().setLastPosition(null);
            useLocatorStore.setState({ detachAnchor: null });
        }
        useLocatorStore.setState({ positionBinding: binding });
        bindingRef.current = binding;
        if (!map && !positionOnly) return;

        let disposed = false;
        const sessionGeneration = ++sessionGenerationRef.current;
        let pausedForPagehide = false;
        let stopConfirmation: (() => void) | undefined;
        const isCurrentSession = () => !disposed && sessionGenerationRef.current === sessionGeneration
            && useAuthStore.getState().sessionOwnerVersion === ownerVersion;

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
            socketTicketRef.current = ticket ?? null;
            socketTicketIssuedAtRef.current = ticket ? Date.now() : 0;
        };

        const cleanupPolling = (reason = 'locator stopped') => {
            trackerRunningRef.current = false;
            if (useLocatorStore.getState().confirmation) useLocatorStore.setState({ confirmation: null });
            if (pollTimerRef.current !== null) {
                window.clearTimeout(pollTimerRef.current);
                pollTimerRef.current = null;
            }
            if (socketRef.current) {
                socketRef.current.close(1000, reason);
                socketRef.current = null;
            }
            updateSocketTicket(null);
            socketReconnectAttemptRef.current = 0;
        };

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

        const onPolicy = (error: EFBackendError) => {
            pauseForErr(error);
            useLocatorStore.getState().openAuth();
        };

        const onNotInGame = (error: EFBackendError) => {
            showErr(error);
            cleanupPolling();
            disableLocatorSync();
        };

        const onUpstream = (error: EFBackendError, onExpired?: (error: EFBackendError) => void): boolean => {
            const kind = errKind(error);
            if (kind === 'expired') {
                onExpired?.(error);
                return true;
            }
            if (kind === 'policy') {
                onPolicy(error);
                return true;
            }
            if (kind === 'notInGame') {
                onNotInGame(error);
                return true;
            }
            return false;
        };

        const planar = map && bindPlanar?.(map, config, synced.current, () => trackerRunningRef.current);
        const boot = () => {
            if (disposed) return;

            const applyPositionUpdate = (payload: PositionResponse['data']) => {
                if (useLocatorStore.getState().confirmation) useLocatorStore.setState({ confirmation: null });
                if (payload?.isOnline === false) {
                    clearInitialConnectionBanner();
                    return;
                }

                const pos = payload?.pos;
                if (!pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) return;
                clearInitialConnectionBanner();

                const mapId = typeof payload.mapId === 'string' ? payload.mapId.trim().toLowerCase() : '';
                const levelId = typeof payload.levelId === 'string' ? payload.levelId.trim().toLowerCase() : '';
                const locator = convertEFPosition({ ...payload, mapId, levelId });
                if (!Number.isFinite(locator.mapZ) || !Number.isFinite(locator.mapX)) return;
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
                        try {
                            const response = await getEFPosition();
                            if (live()) applyPositionUpdate(response.data);
                        } catch (error) {
                            const transient = !(error instanceof EFBackendError) || error.status >= 500 ||
                                error.code === 'ENDFIELD_POSITION_UNAVAILABLE';
                            if (transient && live() && attempt < 3) {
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
                if (pollTimerRef.current !== null) {
                    window.clearTimeout(pollTimerRef.current);
                }
                pollTimerRef.current = window.setTimeout(() => {
                    pollTimerRef.current = null;
                    if (!trackerRunningRef.current || !isCurrentSession()) return;
                    void pollOnce();
                }, delayMs);
            };

            const scheduleSocketReconnect = (delayMs: number) => {
                if (!trackerRunningRef.current || !isCurrentSession()) return;
                if (pollTimerRef.current !== null) {
                    window.clearTimeout(pollTimerRef.current);
                }
                pollTimerRef.current = window.setTimeout(() => {
                    pollTimerRef.current = null;
                    if (!trackerRunningRef.current || !isCurrentSession()) return;
                    startPositionSocket();
                }, delayMs);
            };

            const retryExpiredCredentials = (error: EFBackendError) => {
                showErr(error);
                cleanupPolling();
                useLocatorStore.getState().setLastPosition(null);
                if (errCode(error) === 10002) {
                    disableLocatorSync();
                    return;
                }
                trackerRunningRef.current = true;
                scheduleNextPoll(EXPIRED_CREDENTIAL_RETRY_MS);
            };

            const pollOnce = async () => {
                if (!trackerRunningRef.current || !isCurrentSession()) return;

                try {
                    const response = await getEFPosition({ includeSocketTicket: true });
                    if (!isCurrentSession() || !trackerRunningRef.current) return;
                    updateSocketTicket(response.socketTicket);
                    applyPositionUpdate(response.data);
                    if (response.data.isOnline === false) {
                        scheduleNextPoll((config.intervalMs ?? DEFAULT_LOCATOR_INTERVAL_MS) * 3);
                        return;
                    }
                    startPositionSocket();
                    if (!socketRef.current) {
                        scheduleNextPoll(config.intervalMs ?? DEFAULT_LOCATOR_INTERVAL_MS);
                    }
                } catch (error) {
                    if (!isCurrentSession() || !trackerRunningRef.current) return;
                    if (!(error instanceof EFBackendError)) {
                        disableLocatorSync();
                        return;
                    }
                    if (onUpstream(error, retryExpiredCredentials)) {
                        return;
                    }
                    if (error.code !== 'ENDFIELD_POSITION_UNAVAILABLE') {
                        disableLocatorSync();
                        return;
                    }
                    scheduleNextPoll(POSITION_UNAVAILABLE_RETRY_MS);
                }
            };

            const startPositionSocket = () => {
                if (!isCurrentSession() || !trackerRunningRef.current || socketRef.current) return;
                if (typeof WebSocket === 'undefined') {
                    scheduleNextPoll(config.intervalMs ?? DEFAULT_LOCATOR_INTERVAL_MS);
                    return;
                }

                let sawPosition = false;
                let ticketRejected = false;
                const socket = openEFPositionSocket({
                    socketTicket: socketTicketRef.current,
                });
                socketRef.current = socket;

                socket.addEventListener('message', (event) => {
                    if (!isCurrentSession() || socketRef.current !== socket) return;
                    try {
                        const message = JSON.parse(String(event.data)) as EFPositionSocketMessage;
                        if (message.type === 'status') {
                            return;
                        }
                        if (message.type === 'position') {
                            sawPosition = true;
                            socketReconnectAttemptRef.current = 0;
                            applyPositionUpdate(message.data);
                            return;
                        }

                        if (message.type === 'error') {
                            const error = new EFBackendError(message.error.message || message.error.code || 'Locator stream error.', {
                                status: message.error.status ?? 500,
                                code: message.error.code ?? 'LOCATOR_STREAM_ERROR',
                                details: message.error.details,
                            });
                            if (error.code === 'LOCATOR_SOCKET_TICKET_INVALID') {
                                ticketRejected = true;
                                updateSocketTicket(null);
                                socket.close(1000, 'locator ticket refresh');
                                return;
                            }
                            if (onUpstream(error, retryExpiredCredentials)) {
                                socket.close(1000, 'locator upstream state changed');
                            }
                        }
                    } catch {
                        // Ignore malformed stream frames; the next valid frame will recover state.
                    }
                });

                socket.addEventListener('close', (event) => {
                    if (socketRef.current !== socket) return;
                    socketRef.current = null;
                    if (!isCurrentSession() || !trackerRunningRef.current) return;
                    if (event.code === 1008) {
                        ticketRejected = true;
                        updateSocketTicket(null);
                    }
                    if (sawPosition) socketReconnectAttemptRef.current = 0;

                    const attempt = socketReconnectAttemptRef.current;
                    socketReconnectAttemptRef.current += 1;
                    const delay = attempt < LOCATOR_SOCKET_RETRY_DELAYS_MS.length
                        ? LOCATOR_SOCKET_RETRY_DELAYS_MS[attempt]
                        : LOCATOR_SOCKET_STEADY_RETRY_MS;
                    if (selectLocatorRecovery({
                        ticket: socketTicketRef.current,
                        ticketIssuedAt: socketTicketIssuedAtRef.current,
                        ticketRejected,
                    }) === 'socket') {
                        scheduleSocketReconnect(delay);
                        return;
                    }
                    scheduleNextPoll(delay);
                });

                socket.addEventListener('error', () => {
                    socket.close();
                });
            };

            trackerRunningRef.current = true;
            showInitialConnectionBanner();
            void getEFPosition({ includeBinding: true, includeSocketTicket: true })
                .then((response) => {
                    if (!isCurrentSession() || !trackerRunningRef.current) return;
                    updateSocketTicket(response.socketTicket);
                    startTrackingIfOff();
                    applyPositionUpdate(response.data);
                    startPositionSocket();
                })
                .catch((error: unknown) => {
                    if (!isCurrentSession() || !trackerRunningRef.current) return;
                    if (error instanceof EFBackendError) {
                        if (onUpstream(error, retryExpiredCredentials)) {
                            return;
                        }
                        if (error.code !== 'ENDFIELD_POSITION_UNAVAILABLE') {
                            disableLocatorSync();
                            return;
                        }
                        startTrackingIfOff();
                        scheduleNextPoll(POSITION_UNAVAILABLE_RETRY_MS);
                        return;
                    }
                    disableLocatorSync();
                });
        };

        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);
        boot();

        return () => {
            disposed = true;
            if (sessionGenerationRef.current === sessionGeneration) {
                sessionGenerationRef.current += 1;
            }
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('pageshow', onPageShow);
            planar?.dispose();
            stopConfirmation?.();
            cleanupPolling(parseTrackerConfig() ? 'locator disposed' : 'locator stopped');
        };
    }, [map, configVersion, positionOnly, ownerVersion, bindPlanar]);
}
