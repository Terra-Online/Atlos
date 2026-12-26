import { getAuthBase, getAuthHeaders } from '@/services/http/authRuntime';
import { requestJson as requestHttpJson } from '@/services/http/request';

export const NOTIFICATION_CATEGORIES = ['community', 'system'] as const;

export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export type NotificationType =
    | 'system.submission.approved'
    | 'system.submission.needs_review'
    | 'system.remove_request.resolved'
    | 'community.comment.reply'
    | 'community.comment.vote'
    | 'community.feedback.reply';

export interface NotificationUnreadCounts {
    system: number;
    community: number;
    total: number;
}

export interface NotificationTarget {
    submissionId: string | null;
    parentSubmissionId: string | null;
    markerId: string | null;
    poiHash: string | null;
    poiType: string | null;
}

export interface NotificationItem {
    id: string;
    type: NotificationType;
    payload: Record<string, unknown>;
    target: NotificationTarget;
    readAt: string | null;
    createdAt: string;
    projectedAt?: string;
    isMultiMsg: boolean;
    messages: NotificationItem[];
}

export interface NotificationListResult {
    items: NotificationItem[];
    nextCursor: string | null;
    unread: NotificationUnreadCounts;
}

export interface NotificationLiveUpdate {
    notification: NotificationItem;
    unread: NotificationUnreadCounts;
}

export interface NotificationReadUpdate {
    category: NotificationCategory;
    ids: string[] | null;
    readAt: string;
    unread: NotificationUnreadCounts;
}

export const applyNotificationRead = (
    items: NotificationItem[],
    change: NotificationReadUpdate,
): NotificationItem[] => {
    const ids = change.ids === null ? null : new Set(change.ids);
    const cutoff = Date.parse(change.readAt);
    return items.map((item) => {
        if (
            notificationCategoryForType(item.type) !== change.category ||
            (ids && !ids.has(item.id)) ||
            Date.parse(item.createdAt) > cutoff ||
            Date.parse(item.projectedAt ?? item.createdAt) > cutoff
        ) return item;
        return {
            ...item,
            readAt: item.readAt ?? change.readAt,
            messages: item.messages.map((message) => ({
                ...message,
                readAt: message.readAt ?? change.readAt,
            })),
        };
    });
};

export class NotifyClientError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(message: string, code = 'NOTIFY_ERROR', status?: number) {
        super(message);
        this.name = 'NotifyClientError';
        this.code = code;
        this.status = status;
    }
}

const NOTIFY_API_BASE = `${getAuthBase()}/notify/v1`;
const EMPTY_UNREAD: NotificationUnreadCounts = { system: 0, community: 0, total: 0 };

const isRecord = (value: unknown): value is Record<string, unknown> => (
    Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const asString = (value: unknown): string | null => (
    typeof value === 'string' && value.trim() ? value : null
);

const asCount = (value: unknown): number => {
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
};

const normalizeType = (value: unknown): NotificationType | null => {
    const type = asString(value);
    if (
        type === 'system.submission.approved'
        || type === 'system.submission.needs_review'
        || type === 'system.remove_request.resolved'
        || type === 'community.comment.reply'
        || type === 'community.comment.vote'
        || type === 'community.feedback.reply'
    ) {
        return type;
    }
    return null;
};

export const notificationCategoryForType = (type: NotificationType): NotificationCategory => (
    type.startsWith('community.') ? 'community' : 'system'
);

export const readFeedbackReply = (value: unknown) => {
    if (!isRecord(value)) return null;
    const { ticket, guildId, threadId, messageId, authorName, body } = value;
    if (typeof ticket !== 'string' || !/^(?:OEMFB-A[0-9]{3,}|#[0-9A-F]{16})$/.test(ticket)
        || typeof guildId !== 'string' || !/^\d{17,20}$/.test(guildId)
        || typeof threadId !== 'string' || !/^\d{17,20}$/.test(threadId)
        || typeof messageId !== 'string' || !/^\d{17,20}$/.test(messageId)
        || typeof authorName !== 'string' || typeof body !== 'string') return null;
    return { ticket, guildId, threadId, messageId, authorName, body };
};

export const normalizeNotificationUnread = (value: unknown): NotificationUnreadCounts => {
    if (!isRecord(value)) return { ...EMPTY_UNREAD };
    const system = asCount(value.system);
    const community = asCount(value.community);
    return {
        system,
        community,
        total: Number.isFinite(Number(value.total)) ? asCount(value.total) : system + community,
    };
};

export const normalizeNotificationItem = (
    value: unknown,
): NotificationItem | null => {
    if (!isRecord(value)) return null;

    const rawPayload: Record<string, unknown> = isRecord(value.payload) ? value.payload : {};
    const payload: Record<string, unknown> = {};
    if (rawPayload.kind === 'image' || rawPayload.kind === 'comment') {
        payload.kind = rawPayload.kind;
    }
    if (rawPayload.messageCount !== undefined) {
        payload.messageCount = rawPayload.messageCount;
    }
    const targetValue = isRecord(value.target) ? value.target : {};
    const id = asString(value.id);
    const type = normalizeType(value.type);
    const createdAt = asString(value.createdAt);
    const projectedAt = asString(value.projectedAt);
    if (!id || !type || !createdAt) return null;
    if (type === 'community.feedback.reply') {
        const reply = readFeedbackReply(rawPayload.feedbackReply);
        if (!reply) return null;
        payload.feedbackReply = reply;
    }
    const target = {
        submissionId: asString(targetValue.submissionId),
        parentSubmissionId: asString(targetValue.parentSubmissionId),
        markerId: asString(targetValue.markerId),
        poiHash: asString(targetValue.poiHash),
        poiType: asString(targetValue.poiType),
    };
    const messages = Array.isArray(value.messages)
        ? value.messages.flatMap((item) => {
            const normalized = normalizeNotificationItem(item);
            return normalized ? [normalized] : [];
        })
        : [];

    return {
        id,
        type,
        payload,
        target,
        readAt: asString(value.readAt),
        createdAt,
        ...(projectedAt ? { projectedAt } : {}),
        isMultiMsg: value.isMultiMsg === true,
        messages,
    };
};

const readNotifyError = async (response: Response): Promise<NotifyClientError> => {
    try {
        const payload = await response.json() as {
            code?: string;
            message?: string;
            error?: { code?: string; message?: string };
        };
        return new NotifyClientError(
            payload.message ?? payload.error?.message ?? `HTTP ${response.status}`,
            payload.code ?? payload.error?.code ?? `HTTP_${response.status}`,
            response.status,
        );
    } catch {
        return new NotifyClientError(`HTTP ${response.status}`, `HTTP_${response.status}`, response.status);
    }
};

const requestJson = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    return requestHttpJson(
        NOTIFY_API_BASE,
        path,
        {
            ...init,
            headers: {
                ...getAuthHeaders(),
                ...(init?.headers ?? {}),
            },
        },
        readNotifyError,
    );
};

export const listNotifications = async (
    category: NotificationCategory,
    options: { cursor?: string | null; limit?: number; unreadOnly?: boolean } = {},
): Promise<NotificationListResult> => {
    const query = new URLSearchParams();
    query.set('limit', String(Math.min(50, Math.max(1, options.limit ?? 20))));
    if (options.cursor) query.set('cursor', options.cursor);
    if (options.unreadOnly) query.set('unreadOnly', '1');

    const response = await requestJson<{
        items?: unknown[];
        nextCursor?: unknown;
        unread?: unknown;
    }>(`/${category}/messages?${query.toString()}`);

    return {
        items: (response.items ?? []).flatMap((item) => {
            const normalized = normalizeNotificationItem(item);
            return normalized ? [normalized] : [];
        }),
        nextCursor: asString(response.nextCursor),
        unread: normalizeNotificationUnread(response.unread),
    };
};

export const getNotificationUnreadCounts = async (): Promise<NotificationUnreadCounts> => {
    const response = await requestJson<{ unread?: unknown }>('/unread-count');
    return normalizeNotificationUnread(response.unread);
};

export const syncNotifications = async (signal: AbortSignal): Promise<void> => {
    await requestJson('/sync', { method: 'POST', signal });
};

export const markNotificationsRead = async (
    category: NotificationCategory,
    ids: string[],
): Promise<NotificationUnreadCounts> => {
    const response = await requestJson<{ unread?: unknown }>(
        `/${category}/messages/read`,
        {
            method: 'POST',
            body: JSON.stringify({ ids }),
        },
    );
    return normalizeNotificationUnread(response.unread);
};

export const markAllNotificationsRead = async (
    category: NotificationCategory,
): Promise<NotificationUnreadCounts> => {
    const response = await requestJson<{ unread?: unknown }>(`/${category}/read-all`, { method: 'POST' });
    return normalizeNotificationUnread(response.unread);
};

interface NotificationLiveOptions {
    onUpdate: (update: NotificationLiveUpdate) => void;
    onReady?: (unread: NotificationUnreadCounts) => void;
    onOpen?: () => void;
    onRead?: (update: NotificationReadUpdate) => void;
}

const NOTIFICATION_HEARTBEAT_INTERVAL_MS = 50_000;
const NOTIFICATION_HEARTBEAT_ACK_TIMEOUT_MS = 15_000;
const NOTIFICATION_HEARTBEAT_MISSES_BEFORE_CLOSE = 2;
const NOTIFICATION_STABLE_HEARTBEAT_COUNT = 2;
const NOTIFICATION_AUTO_HEARTBEAT = 'OEMping1';

const createMessageId = (): string => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const token = Array.from(bytes)
        .map((byte) => alphabet[byte % alphabet.length])
        .join('');
    return token === NOTIFICATION_AUTO_HEARTBEAT ? createMessageId() : token;
};

const notificationLiveUrl = (): string => {
    const url = new URL(`${getAuthBase()}/notify/v1/live`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('clientId', crypto.randomUUID());
    return url.toString();
};

export const subscribeNotificationLive = ({
    onUpdate,
    onReady,
    onOpen,
    onRead,
}: NotificationLiveOptions): (() => void) => {
    if (typeof WebSocket === 'undefined') return () => undefined;

    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let heartbeatTimer: number | undefined;
    let heartbeatAckTimer: number | undefined;
    let pendingHeartbeatToken: string | null = null;
    let useNonceHeartbeat = false;
    let acknowledgedHeartbeats = 0;
    let missedHeartbeats = 0;
    let reconnectAttempt = 0;
    let stopped = false;
    let pageHidden = false;

    const stopHeartbeat = () => {
        if (heartbeatTimer !== undefined) {
            window.clearInterval(heartbeatTimer);
            heartbeatTimer = undefined;
        }
        if (heartbeatAckTimer !== undefined) {
            window.clearTimeout(heartbeatAckTimer);
            heartbeatAckTimer = undefined;
        }
        pendingHeartbeatToken = null;
    };

    const startHeartbeat = (currentSocket: WebSocket) => {
        stopHeartbeat();
        const sendHeartbeat = () => {
            if (currentSocket.readyState !== WebSocket.OPEN) return;
            const token = useNonceHeartbeat ? createMessageId() : NOTIFICATION_AUTO_HEARTBEAT;
            try {
                currentSocket.send(token);
                pendingHeartbeatToken = token;
                heartbeatAckTimer = window.setTimeout(() => {
                    heartbeatAckTimer = undefined;
                    if (
                        socket !== currentSocket ||
                        pendingHeartbeatToken !== token
                    )
                        return;
                    missedHeartbeats += 1;
                    // Never reuse the static token after a timeout: its late echo
                    // must not acknowledge the next probe. Keep existing timings.
                    useNonceHeartbeat = true;
                    pendingHeartbeatToken = null;
                    if (
                        missedHeartbeats >=
                        NOTIFICATION_HEARTBEAT_MISSES_BEFORE_CLOSE
                    ) {
                        currentSocket.close(
                            4000,
                            'notification heartbeat timeout',
                        );
                    }
                }, NOTIFICATION_HEARTBEAT_ACK_TIMEOUT_MS);
            } catch {
                currentSocket.close();
            }
        };
        heartbeatTimer = window.setInterval(
            sendHeartbeat,
            NOTIFICATION_HEARTBEAT_INTERVAL_MS,
        );
    };

    const scheduleReconnect = () => {
        if (
            stopped ||
            pageHidden ||
            reconnectTimer !== undefined ||
            navigator.onLine === false
        )
            return;
        const baseDelay = Math.min(30_000, 1_000 * 2 ** reconnectAttempt);
        const delay = Math.round(baseDelay * (0.75 + Math.random() * 0.5));
        reconnectAttempt += 1;
        reconnectTimer = window.setTimeout(() => {
            reconnectTimer = undefined;
            connect();
        }, delay);
    };

    const connect = () => {
        if (
            stopped ||
            pageHidden ||
            navigator.onLine === false ||
            socket?.readyState === WebSocket.CONNECTING ||
            socket?.readyState === WebSocket.OPEN
        )
            return;
        const liveUrl = notificationLiveUrl();
        const currentSocket = new WebSocket(liveUrl);
        socket = currentSocket;
        let receivedUpdateSinceConnect = false;
        acknowledgedHeartbeats = 0;
        missedHeartbeats = 0;
        useNonceHeartbeat = false;
        currentSocket.addEventListener('open', () => {
            if (socket !== currentSocket) return;
            startHeartbeat(currentSocket);
            onOpen?.();
        });
        currentSocket.addEventListener('message', (event) => {
            if (socket !== currentSocket) return;
            if (typeof event.data !== 'string') return;
            if (event.data === pendingHeartbeatToken) {
                pendingHeartbeatToken = null;
                if (heartbeatAckTimer !== undefined) {
                    window.clearTimeout(heartbeatAckTimer);
                    heartbeatAckTimer = undefined;
                }
                acknowledgedHeartbeats += 1;
                missedHeartbeats = 0;
                if (
                    acknowledgedHeartbeats >=
                    NOTIFICATION_STABLE_HEARTBEAT_COUNT
                ) {
                    reconnectAttempt = 0;
                }
                return;
            }
            try {
                const raw = JSON.parse(event.data) as unknown;
                if (!isRecord(raw)) return;
                if (raw.event === 'notification.ready') {
                    if (!receivedUpdateSinceConnect)
                        onReady?.(normalizeNotificationUnread(raw.unread));
                    return;
                }
                if (raw.event === 'notification.read') {
                    if ((raw.category !== 'system' && raw.category !== 'community') ||
                        typeof raw.readAt !== 'string' || !Number.isFinite(Date.parse(raw.readAt)) ||
                        (raw.ids !== null && (!Array.isArray(raw.ids) || raw.ids.length > 100 || !raw.ids.every((id) => typeof id === 'string')))) return;
                    receivedUpdateSinceConnect = true;
                    onRead?.({ category: raw.category, ids: raw.ids,
                        readAt: raw.readAt, unread: normalizeNotificationUnread(raw.unread) });
                    return;
                }
                if (raw.event !== 'notification.upserted') return;
                const notification = normalizeNotificationItem(
                    raw.notification,
                );
                if (!notification) return;
                receivedUpdateSinceConnect = true;
                onUpdate({
                    notification,
                    unread: normalizeNotificationUnread(raw.unread),
                });
            } catch {
                // Ignore malformed live messages and keep the connection alive.
            }
        });
        currentSocket.addEventListener('close', () => {
            if (socket !== currentSocket) return;
            socket = null;
            stopHeartbeat();
            scheduleReconnect();
        });
    };

    const suspend = (reason: string) => {
        if (reconnectTimer !== undefined) {
            window.clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
        }
        stopHeartbeat();
        // Detach before closing so late events cannot restart the old heartbeat.
        const closing = socket;
        socket = null;
        closing?.close(1000, reason);
    };

    const handleOffline = () => {
        suspend('browser offline');
    };

    const handleOnline = () => {
        reconnectAttempt = 0;
        connect();
    };

    const handlePageHide = () => {
        pageHidden = true;
        suspend('page hidden');
    };

    const handlePageShow = () => {
        pageHidden = false;
        reconnectAttempt = 0;
        connect();
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    connect();
    return () => {
        stopped = true;
        window.removeEventListener('offline', handleOffline);
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('pagehide', handlePageHide);
        window.removeEventListener('pageshow', handlePageShow);
        if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
        stopHeartbeat();
        socket?.close(1000, 'notification subscription closed');
        socket = null;
    };
};
