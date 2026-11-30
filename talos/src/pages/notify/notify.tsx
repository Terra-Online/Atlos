import { EntryButton } from '@/component/button/EntryButton';
import { useFontRegion } from '@/locale/useFontRegion';
import Feed from '@/component/feed/Feed';
import React, {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import Modal from '@/component/modal/modal';
import { TabView, type TabViewItem } from '@/component/tabView';
import { formatIcuMessage } from '@/locale/messageFormat';
import { useAuthStore } from '@/store/auth';
import { useLocale, useTranslateGame, useTranslateUI } from '@/locale';
import {
    findMarkerById,
    MARKER_TYPE_DICT,
    type IMarkerData,
} from '@/data/marker';
import { SUBREGION_DICT } from '@/data/map';
import { formatRelativeTime, parseTimestamp } from '@/lib/format/time';
import { plainRubyText } from '@/lib/i18n/ruby.js';
import { navigateToMarkerId, type MarkerContentTarget } from '@/services/map';
import { useDevice } from '@/platform/device';
import { openOemAuthModal } from '@/component/shared/account/authEvents';
import {
    getNotificationUnreadCounts,
    listNotifications,
    markAllNotificationsRead,
    markNotificationsRead,
    NOTIFICATION_CATEGORIES,
    notificationCategoryForType,
    readFeedbackReply,
    type NotificationCategory,
    type NotificationItem,
    subscribeNotificationLive,
    syncNotifications,
    applyNotificationRead,
    type NotificationReadUpdate,
    type NotificationLiveUpdate,
    type NotificationUnreadCounts,
} from '@/services/notifications/client';
import NotificationIcon from '@/assets/logos/group.svg?react';
import CheckAllIcon from '@/assets/logos/collectall.svg?react';
import CommunityIcon from '@/assets/logos/reply.svg?react';
import ModerationIcon from '@/assets/logos/moderator.svg?react';
import GitHubLogo from '@/assets/images/UI/media/github.svg?react';
import DiscordLogo from '@/assets/images/UI/media/discord.svg?react';
import SklandLogo from '@/assets/images/UI/media/SklandLogo';
import SkportLogo from '@/assets/images/UI/media/skport.svg?react';
import {
    formatNotificationMessage,
    type NotificationSubjectKind,
    type NotificationTemplateName,
} from '@/pages/notify/notificationMessage';
import {
    createNotificationReadBatcher,
    createNotificationVisibilityObserver,
    NOTIFICATION_READ_BATCH_SIZE,
    type NotificationReadBatcher,
} from '@/pages/notify/notificationRead';
import { notificationCards, type CardItem } from '@/pages/notify/notificationCards';
import styles from '@/pages/notify/notify.module.scss';
import { useNearViewport } from '@/lib/dom/useNearViewport';
import { retryLoad } from '@/lib/async/retryLoad';

interface NotifyProps {
    open: boolean;
    onClose: () => void;
    onChange?: (open: boolean) => void;
    onUnreadChange?: (unread: NotificationUnreadCounts) => void;
}

interface CategoryFeed {
    items: NotificationItem[];
    nextCursor: string | null;
    loading: boolean;
    loadingMore: boolean;
    error: boolean;
}

interface PendingPage {
    changes: (NotificationReadUpdate | NotificationLiveUpdate)[];
}

interface SocialLink {
    icon: React.FC<React.SVGProps<SVGSVGElement>>;
    url: string;
    name: string;
    platform: 'discord' | 'github' | 'skland' | 'skport';
}

const EMPTY_UNREAD: NotificationUnreadCounts = {
    system: 0,
    community: 0,
    total: 0,
};

const emptyFeed = (): CategoryFeed => ({
    items: [],
    nextCursor: null,
    loading: false,
    loadingMore: false,
    error: false,
});

const SOCIAL_LINKS: SocialLink[] = [
    {
        icon: DiscordLogo,
        url: 'https://discord.gg/BFMAKZSUG7',
        name: 'Discord',
        platform: 'discord',
    },
    {
        icon: GitHubLogo,
        url: 'https://github.com/Terra-Online/Atlos',
        name: 'GitHub',
        platform: 'github',
    },
    {
        icon: SklandLogo,
        url: 'https://www.skland.com/profile?id=2730585909766',
        name: 'Skland',
        platform: 'skland',
    },
    {
        icon: SkportLogo,
        url: 'https://www.skport.com/profile?id=3182563593139&cate=2',
        name: 'Skport',
        platform: 'skport',
    },
];

const NotificationEmptyState = ({
    children,
}: {
    children: React.ReactNode;
}) => (
    <div className={styles.emptyState}>
        <div className={styles.emptyDivider} aria-hidden='true' />
        <p className={styles.emptyRule}>{children}</p>
    </div>
);

const interpolateSimpleNodes = (
    template: string,
    replacements: Record<string, React.ReactNode>,
): React.ReactNode[] =>
    template
        .split(/(\{[A-Za-z]+\})/g)
        .filter(Boolean)
        .map((part, index) => {
            const key =
                part.startsWith('{') && part.endsWith('}')
                    ? part.slice(1, -1)
                    : '';
            return (
                <React.Fragment key={`${part}:${index}`}>
                    {key && key in replacements ? replacements[key] : part}
                </React.Fragment>
            );
        });

const updateItemReadState = (
    items: NotificationItem[],
    ids: Set<string>,
): NotificationItem[] => {
    const readAt = new Date().toISOString();
    return items.map((item) => {
        if (!ids.has(item.id)) return item;
        return {
            ...item,
            readAt: item.readAt ?? readAt,
            messages: item.messages.map((message) => ({
                ...message,
                readAt: message.readAt ?? readAt,
            })),
        };
    });
};

const notificationCreatedAtMs = (item: NotificationItem): number =>
    parseTimestamp(item.createdAt)?.getTime() ?? 0;

const newestFirst = (left: NotificationItem, right: NotificationItem): number =>
    notificationCreatedAtMs(right) - notificationCreatedAtMs(left);

const mergeItems = (
    current: NotificationItem[],
    incoming: NotificationItem[],
): NotificationItem[] => {
    const ids = new Set(current.map((item) => item.id));
    return [...current, ...incoming.filter((item) => !ids.has(item.id))].sort(newestFirst);
};

const upsertItem = (
    items: NotificationItem[],
    incoming: NotificationItem,
): NotificationItem[] =>
    [incoming, ...items.filter((item) => item.id !== incoming.id)].sort(newestFirst);

const markerPromiseCache = new Map<string, Promise<IMarkerData | null>>();

const getNotificationMarker = (
    markerId: string,
): Promise<IMarkerData | null> => {
    const cached = markerPromiseCache.get(markerId);
    if (cached) return cached;
    const pending = findMarkerById(markerId).catch((error: unknown) => {
        markerPromiseCache.delete(markerId);
        throw error;
    });
    markerPromiseCache.set(markerId, pending);
    return pending;
};

const formatPointName = (
    name: string,
    area: string,
    locale: string,
): string => {
    const usesCjkPunctuation = /^(zh|ja|ko)(-|$)/i.test(locale);
    if (usesCjkPunctuation) return `「${area ? `${name}・${area}` : name}」`;
    const separator = /^ar(-|$)/i.test(locale) ? '، ' : ', ';
    return `(${area ? `${name}${separator}${area}` : name})`;
};

interface NotificationMessageProps {
    item: NotificationItem;
    active: boolean;
    onNavigate: (item: NotificationItem) => void;
}

const NotificationMessage = ({
    item,
    active,
    onNavigate,
}: NotificationMessageProps) => {
    const t = useTranslateUI();
    const tGame = useTranslateGame();
    const locale = useLocale();
    const feedbackReply = item.type === 'community.feedback.reply'
        ? readFeedbackReply(item.payload.feedbackReply)
        : null;
    const feedbackTitle = feedbackReply ? t('notification.feedbackReply.title') : '';
    const markerId = item.target.markerId;
    const [marker, setMarker] = useState<IMarkerData | null>(null);
    const kind = item.payload.kind;
    const subjectKey: NotificationSubjectKind =
        kind === 'image'
            ? 'image'
            : kind === 'comment' ||
                notificationCategoryForType(item.type) === 'community'
              ? 'comment'
              : 'submission';
    let templateName: NotificationTemplateName = 'needsReview';
    if (item.type === 'system.submission.approved') templateName = 'approved';
    if (item.type === 'system.remove_request.resolved')
        templateName = 'removeResolved';
    if (item.type === 'community.comment.reply') templateName = 'reply';
    if (item.type === 'community.comment.vote') {
        templateName = 'vote';
    } else if (item.isMultiMsg) {
        templateName = 'multiple';
    }
    const template = t(`notification.types.${templateName}`);
    const translatedSubject = t(`notification.subject.${subjectKey}`);
    const poiType = item.target.poiType ?? marker?.type ?? '';
    const translatedPointName = poiType
        ? tGame(`markerType.key.${poiType}`)
        : '';
    const pointName =
        translatedPointName &&
        translatedPointName !== `markerType.key.${poiType}`
            ? translatedPointName
            : poiType;
    const isArchive = MARKER_TYPE_DICT[poiType]?.category.main === 'files';
    const subregion =
        !isArchive && marker ? SUBREGION_DICT[marker.subregId] : undefined;
    const regionCode = marker?.subregId.split('_')[0] ?? '';
    const subregionKey =
        subregion && regionCode
            ? `region.${regionCode}.sub.${subregion.name}.name`
            : '';
    const translatedSubregionName = subregionKey ? tGame(subregionKey) : '';
    const subregionName =
        translatedSubregionName && translatedSubregionName !== subregionKey
            ? plainRubyText(translatedSubregionName)
            : '';
    const pointLabel = pointName
        ? formatPointName(pointName, subregionName, locale)
        : '';
    const fontRef = useFontRegion([
        { faces: ['h', 'm'], text: feedbackReply ? feedbackTitle : translatedSubject, localized: 'ui' },
        feedbackReply
            ? { faces: ['m'], text: feedbackReply.authorName }
            : { faces: ['m'], text: pointLabel, localized: 'game' },
        { faces: ['r'], text: feedbackReply?.body ?? '' },
    ], { scope: 'background' });
    const countValue = Number(item.payload.messageCount);
    const count =
        Number.isFinite(countValue) && countValue > 0
            ? Math.trunc(countValue)
            : Math.max(1, item.messages.length);

    useEffect(() => { setMarker(null); }, [markerId]);
    useEffect(() => {
        if (!active || !markerId) return undefined;
        const controller = new AbortController();
        void retryLoad(() => getNotificationMarker(markerId), {
            signal: controller.signal,
            onRetry: (error) => console.warn('Notification marker unavailable:', error),
        }).then((nextMarker) => {
            if (!controller.signal.aborted) setMarker(nextMarker);
        }).catch((error: unknown) => {
            if (!controller.signal.aborted) console.error('Notification marker loading stopped:', error);
        });
        return () => { controller.abort(); };
    }, [active, markerId]);

    if (feedbackReply) {
        const { ticket, guildId, threadId, messageId, authorName, body } = feedbackReply;
        const displayedTicket = `[${ticket.startsWith('#') ? ticket : `#${ticket}`}]`;
        const href = `https://discord.com/channels/${guildId}/${threadId}/${messageId}`;
        const title = formatIcuMessage<React.ReactNode>(feedbackTitle, locale, {
            ticket: displayedTicket,
            author: <bdi>{authorName}</bdi>,
            ticketTag: (parts) => <bdi className={styles.replyTicket} dir="ltr">{parts}</bdi>,
            replyLink: (parts) => (
                <a className={styles.keyword} href={href} target="_blank" rel="noopener noreferrer">
                    {parts}
                </a>
            ),
            authorTag: (parts) => <span className={styles.replyAuthor}>{parts}</span>,
        });
        return (
            <div ref={fontRef} className={`${styles.messageText} ${styles.feedbackReply}`}>
                <div className={styles.replyTitle}>{React.Children.toArray(title)}</div>
                {body && <span className={styles.replyBody}>{body}</span>}
            </div>
        );
    }

    const canNavigate = Boolean(markerId) && !item.isMultiMsg;
    const renderSubject = (parts: React.ReactNode[]) =>
        canNavigate ? (
            <button
                type='button'
                className={styles.keyword}
                onClick={(event) => {
                    event.stopPropagation();
                    onNavigate(item);
                }}
            >
                {parts}
            </button>
        ) : (
            <span className={styles.keyword}>{parts}</span>
        );
    const renderPoint = (parts: React.ReactNode[]) =>
        pointLabel ? <span className={styles.pointName}>{parts}</span> : null;

    return (
        <span ref={fontRef} className={styles.messageText}>
            {React.Children.toArray(
                formatNotificationMessage({
                    template,
                    locale,
                    kind: subjectKey,
                    subject: translatedSubject,
                    point: pointLabel,
                    count,
                    renderSubject,
                    renderPoint,
                }),
            )}
        </span>
    );
};

interface NotificationCardProps {
    item: CardItem;
    active: boolean;
    expanded: boolean;
    onToggle: (item: CardItem) => void;
    onRead: (item: CardItem) => void;
    onNavigate: (item: NotificationItem, readItem?: CardItem) => void;
}

const NotificationCard = ({
    item,
    active,
    expanded,
    onToggle,
    onRead,
    onNavigate,
}: NotificationCardProps) => {
    const t = useTranslateUI();
    const locale = useLocale();
    const [collapsing, setCollapsing] = useState(false);
    const previousExpandedRef = useRef(expanded);
    const collapseTimerRef = useRef<number | undefined>(undefined);
    const createdAt = parseTimestamp(item.createdAt);
    const timeLabel = createdAt
        ? formatRelativeTime(createdAt, { locale })
        : '';

    useLayoutEffect(() => {
        const wasExpanded = previousExpandedRef.current;
        previousExpandedRef.current = expanded;

        if (collapseTimerRef.current !== undefined) {
            window.clearTimeout(collapseTimerRef.current);
            collapseTimerRef.current = undefined;
        }
        if (expanded) {
            setCollapsing(false);
            return undefined;
        }
        if (!wasExpanded) return undefined;

        setCollapsing(true);
        collapseTimerRef.current = window.setTimeout(() => {
            setCollapsing(false);
            collapseTimerRef.current = undefined;
        }, 320);
        return () => {
            if (collapseTimerRef.current !== undefined) {
                window.clearTimeout(collapseTimerRef.current);
                collapseTimerRef.current = undefined;
            }
        };
    }, [expanded]);

    return (
        <article
            className={styles.notificationCard}
            data-notification-id={item.id}
            data-type={item.type}
            data-expandable={item.isMultiMsg ? 'true' : 'false'}
            data-expanded={expanded ? 'true' : 'false'}
            data-collapsing={collapsing ? 'true' : 'false'}
            data-unread={item.readAt ? 'false' : 'true'}
            role={item.isMultiMsg ? 'button' : undefined}
            tabIndex={item.isMultiMsg ? 0 : undefined}
            aria-expanded={item.isMultiMsg ? expanded : undefined}
            onClick={() => (item.isMultiMsg ? onToggle(item) : onRead(item))}
            onKeyDown={(event) => {
                if (!item.isMultiMsg || event.target !== event.currentTarget)
                    return;
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                onToggle(item);
            }}
        >
            <div className={styles.cardBody}>
                <div className={styles.cardMessage}>
                    <NotificationMessage item={item} active={active} onNavigate={onNavigate} />
                </div>
            </div>
            {item.isMultiMsg && (
                <div
                    className={styles.clusterReveal}
                    aria-hidden={expanded ? undefined : true}
                >
                    <ul className={styles.clusterMessages}>
                        {item.messages.length > 0 ? (
                            item.messages.map((message) => (
                                <li
                                    className={styles.clusterMessage}
                                    key={message.id}
                                >
                                    <NotificationMessage
                                        item={message}
                                        active={active}
                                        onNavigate={(targetItem) =>
                                            onNavigate(targetItem, item)
                                        }
                                    />
                                </li>
                            ))
                        ) : (
                            <li className={styles.noClusterDetails}>
                                {t('notification.noDetails')}
                            </li>
                        )}
                    </ul>
                </div>
            )}
            <time className={styles.cardTime} dateTime={item.createdAt}>
                {timeLabel}
            </time>
        </article>
    );
};

const NotifyModal: React.FC<NotifyProps> = ({
    open,
    onClose,
    onChange,
    onUnreadChange,
}) => {
    const t = useTranslateUI();
    const { isMobile } = useDevice();
    const sessionUser = useAuthStore((state) => state.sessionUser);
    const sessionUid = sessionUser?.uid;
    const sessionVersion = useAuthStore((state) => state.sessionVersion);
    const [activeCategory, setActiveCategory] =
        useState<NotificationCategory>('community');
    const [unread, setUnread] =
        useState<NotificationUnreadCounts>(EMPTY_UNREAD);
    const [feeds, setFeeds] = useState<
        Record<NotificationCategory, CategoryFeed>
    >({
        community: emptyFeed(),
        system: emptyFeed(),
    });
    const [expandedIds, setExpandedIds] = useState<Set<string>>(
        () => new Set(),
    );
    const [markingAll, setMarkingAll] = useState(false);
    const [syncVersion, setSyncVersion] = useState(0);
    const handledSyncVersionRef = useRef(0);
    const inboxSyncRef = useRef<{ done: Promise<void>; canceled: boolean } | null>(null);
    // Only the latest request in each category can update its feed.
    const pendingPages = useRef<Record<NotificationCategory, PendingPage | null>>({
        community: null,
        system: null,
    });
    const liveRevisionRef = useRef(0);
    const sessionRevisionRef = useRef(0);
    const readIdsRef = useRef(new Set<string>());
    const readBatcherRef =
        useRef<NotificationReadBatcher<NotificationCategory> | null>(null);
    const notificationListRef = useRef<HTMLDivElement | null>(null);
    const loadMoreRef = useRef<HTMLDivElement | null>(null);

    const isCurrentSession = useCallback((revision: number, version: number) => {
        const current = useAuthStore.getState();
        return sessionRevisionRef.current === revision
            && current.sessionVersion === version
            && current.sessionUser?.uid === sessionUid;
    }, [sessionUid]);

    const publishUnread = useCallback(
        (nextUnread: NotificationUnreadCounts) => {
            setUnread(nextUnread);
            onUnreadChange?.(nextUnread);
        },
        [onUnreadChange],
    );

    const loadCategory = useCallback(
        async (category: NotificationCategory, append = false) => {
            if (!sessionUid) return;
            if (!isCurrentSession(sessionRevisionRef.current, sessionVersion)) return;
            const cursor = append ? feeds[category].nextCursor : null;
            const page: PendingPage = { changes: [] };
            pendingPages.current[category] = page;
            const startLiveRevision = liveRevisionRef.current;
            const startSessionRevision = sessionRevisionRef.current;
            setFeeds((current) => ({
                ...current,
                [category]: {
                    ...current[category],
                    loading: !append,
                    loadingMore: append,
                    error: false,
                },
            }));
            try {
                const sync = inboxSyncRef.current;
                if (sync) {
                    await sync.done;
                    if (sync.canceled ||
                        !isCurrentSession(startSessionRevision, sessionVersion) ||
                        pendingPages.current[category] !== page) return;
                }
                const result = await listNotifications(category, {
                    cursor,
                    limit: 20,
                });
                if (!isCurrentSession(startSessionRevision, sessionVersion) ||
                    pendingPages.current[category] !== page) return;
                // Keep live changes that arrived after this HTTP request started.
                const items = page.changes.reduce((items, change) => {
                    if ('notification' in change) {
                        return upsertItem(items, change.notification);
                    }
                    return applyNotificationRead(items, change);
                }, result.items);
                const receivedLiveUpdate =
                    liveRevisionRef.current !== startLiveRevision;
                setFeeds((current) => ({
                    ...current,
                    [category]: {
                        items:
                            append
                                ? mergeItems(
                                      current[category].items,
                                      items,
                                  )
                                : items,
                        nextCursor: result.nextCursor,
                        loading: false,
                        loadingMore: false,
                        error: false,
                    },
                }));
                if (!receivedLiveUpdate) publishUnread(result.unread);
            } catch {
                if (!isCurrentSession(startSessionRevision, sessionVersion) ||
                    pendingPages.current[category] !== page) return;
                setFeeds((current) => ({
                    ...current,
                    [category]: {
                        ...current[category],
                        loading: false,
                        loadingMore: false,
                        error: true,
                    },
                }));
            } finally {
                // An older request must not clear its replacement.
                if (pendingPages.current[category] === page)
                    pendingPages.current[category] = null;
            }
        },
        [feeds, isCurrentSession, publishUnread, sessionUid, sessionVersion],
    );

    useEffect(() => {
        sessionRevisionRef.current += 1;
        setFeeds({ community: emptyFeed(), system: emptyFeed() });
        setExpandedIds(new Set());
        setMarkingAll(false);
        readIdsRef.current.clear();
        pendingPages.current = { community: null, system: null };
        liveRevisionRef.current = 0;
        publishUnread(EMPTY_UNREAD);
        return () => { sessionRevisionRef.current += 1; };
    }, [publishUnread, sessionUid, sessionVersion]);

    useEffect(() => {
        if (!sessionUid) return undefined;
        const sessionRevision = sessionRevisionRef.current;
        const batcher = createNotificationReadBatcher({
            send: async (category: NotificationCategory, ids: string[]) => {
                const revision = liveRevisionRef.current;
                const unread = isCurrentSession(sessionRevision, sessionVersion)
                    ? await markNotificationsRead(category, ids) : EMPTY_UNREAD;
                return { unread, revision };
            },
            onResult: ({ unread, revision }) => {
                if (isCurrentSession(sessionRevision, sessionVersion) && revision === liveRevisionRef.current)
                    publishUnread(unread);
            },
        });
        readBatcherRef.current = batcher;
        return () => {
            batcher.dispose();
            if (readBatcherRef.current === batcher)
                readBatcherRef.current = null;
        };
    }, [isCurrentSession, publishUnread, sessionUid, sessionVersion]);

    useEffect(() => {
        if (!open) return;
        if (!sessionUid) {
            setFeeds({ community: emptyFeed(), system: emptyFeed() });
            publishUnread(EMPTY_UNREAD);
            return;
        }
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 5_000);
        const sync = {
            canceled: false,
            // Older workers have no /sync route. Keep loading their inbox on failure.
            done: syncNotifications(controller.signal).catch(() => undefined).finally(() => {
                window.clearTimeout(timeout);
                if (inboxSyncRef.current === sync) inboxSyncRef.current = null;
            }),
        };
        inboxSyncRef.current = sync;
        void Promise.all(
            NOTIFICATION_CATEGORIES.map((category) => loadCategory(category)),
        );
        return () => {
            sync.canceled = true;
            if (inboxSyncRef.current === sync) inboxSyncRef.current = null;
            window.clearTimeout(timeout);
            controller.abort();
        };
        // Initial loads do not consume a cursor from the captured feed state.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, sessionUid, sessionVersion]);

    useEffect(() => {
        if (!sessionUid) return;
        let disposed = false;
        const revision = sessionRevisionRef.current;
        const active = () => !disposed && isCurrentSession(revision, sessionVersion);
        const stop = subscribeNotificationLive({
            onOpen: () => { if (active()) setSyncVersion((version) => version + 1); },
            onReady: (counts) => { if (active()) { liveRevisionRef.current++; publishUnread(counts); } },
            onUpdate: (update) => {
                if (!active()) return;
                liveRevisionRef.current++;
                readIdsRef.current.delete(update.notification.id);
                const category = notificationCategoryForType(update.notification.type);
                pendingPages.current[category]?.changes.push(update);
                publishUnread(update.unread);
                setFeeds((current) => ({ ...current, [category]: { ...current[category],
                    items: upsertItem(current[category].items, update.notification) } }));
            },
            onRead: (change) => {
                if (!active()) return;
                liveRevisionRef.current++;
                pendingPages.current[change.category]?.changes.push(change);
                publishUnread(change.unread);
                setFeeds((current) => ({ ...current, [change.category]: { ...current[change.category],
                    items: applyNotificationRead(current[change.category].items, change) } }));
            },
        });
        return () => { disposed = true; stop(); };
    }, [isCurrentSession, publishUnread, sessionUid, sessionVersion]);

    useEffect(() => {
        if (!open) {
            readIdsRef.current.clear();
            handledSyncVersionRef.current = syncVersion;
            return;
        }
        if (syncVersion <= handledSyncVersionRef.current) return;
        handledSyncVersionRef.current = syncVersion;
        void Promise.all(
            NOTIFICATION_CATEGORIES.map((category) => loadCategory(category)),
        );
    }, [loadCategory, open, syncVersion]);

    const handleRead = useCallback(
        (item: CardItem) => {
            if (
                item.readAt ||
                !sessionUser ||
                markingAll ||
                !isCurrentSession(sessionRevisionRef.current, sessionVersion)
            )
                return;
            const ids = (item.memberIds ?? [item.id]).filter((id) => !readIdsRef.current.has(id));
            if (ids.length === 0) return;
            for (const id of ids) readIdsRef.current.add(id);
            const readIds = new Set(ids);
            const category = notificationCategoryForType(item.type);
            setFeeds((current) => ({
                ...current,
                [category]: {
                    ...current[category],
                    items: updateItemReadState(
                        current[category].items,
                        readIds,
                    ),
                },
            }));
            const batcher = readBatcherRef.current;
            if (batcher) {
                for (const id of ids) batcher.enqueue(category, id);
            } else {
                const sessionRevision = sessionRevisionRef.current;
                const revision = liveRevisionRef.current;
                void (async () => {
                    for (let offset = 0; offset < ids.length; offset += NOTIFICATION_READ_BATCH_SIZE) {
                        if (!isCurrentSession(sessionRevision, sessionVersion)) return;
                        const nextUnread = await markNotificationsRead(category, ids.slice(offset, offset + NOTIFICATION_READ_BATCH_SIZE));
                        if (isCurrentSession(sessionRevision, sessionVersion) && revision === liveRevisionRef.current) publishUnread(nextUnread);
                    }
                })().catch(() => undefined);
            }
        },
        [isCurrentSession, markingAll, publishUnread, sessionUser, sessionVersion],
    );

    const handleToggle = useCallback(
        (item: CardItem) => {
            handleRead(item);
            setExpandedIds((current) => {
                const next = new Set(current);
                if (next.has(item.id)) next.delete(item.id);
                else next.add(item.id);
                return next;
            });
        },
        [handleRead],
    );

    const handleNavigate = useCallback(
        (item: NotificationItem, readItem: CardItem = item) => {
            const markerId = item.target.markerId;
            if (!markerId) return;
            const submissionId = item.target.submissionId?.trim();
            const kind = item.payload.kind;
            const content: MarkerContentTarget | undefined = submissionId && (kind === 'image' || kind === 'comment')
                ? { kind, id: submissionId }
                : undefined;
            handleRead(readItem);
            onClose();
            onChange?.(false);
            void navigateToMarkerId(markerId, {
                content,
            });
        },
        [handleRead, onChange, onClose],
    );

    const handleOpenAuth = useCallback(() => {
        onClose();
        onChange?.(false);
        openOemAuthModal('login');
    }, [onChange, onClose]);

    const handleMarkAll = useCallback(async () => {
        if (!sessionUser || unread.total === 0 || markingAll) return;
        const sessionRevision = sessionRevisionRef.current;
        // The store changes before React's effects run; reject stale handlers in that window too.
        if (!isCurrentSession(sessionRevision, sessionVersion)) return;
        const originals = new Map(Object.values(feeds).flatMap((feed) => feed.items.map((item) => [item.id, item.createdAt] as const)));
        setMarkingAll(true);
        try {
            await readBatcherRef.current?.flush();
            if (!isCurrentSession(sessionRevision, sessionVersion)) return;
            await Promise.all([
                markAllNotificationsRead('community'),
                markAllNotificationsRead('system'),
            ]);
            if (!isCurrentSession(sessionRevision, sessionVersion)) return;
            const revision = liveRevisionRef.current;
            const nextUnread = await getNotificationUnreadCounts();
            if (!isCurrentSession(sessionRevision, sessionVersion)) return;
            setFeeds((current) => ({
                community: {
                    ...current.community,
                    items: current.community.items.map((item) => originals.get(item.id) !== item.createdAt ? item : ({
                        ...item,
                        readAt: item.readAt ?? new Date().toISOString(),
                    })),
                },
                system: {
                    ...current.system,
                    items: current.system.items.map((item) => originals.get(item.id) !== item.createdAt ? item : ({
                        ...item,
                        readAt: item.readAt ?? new Date().toISOString(),
                    })),
                },
            }));
            if (revision === liveRevisionRef.current) publishUnread(nextUnread);
        } catch {
            // Keep the current unread state when either category update fails.
        } finally {
            if (isCurrentSession(sessionRevision, sessionVersion)) setMarkingAll(false);
        }
    }, [feeds, isCurrentSession, markingAll, publishUnread, sessionUser, sessionVersion, unread.total]);

    const modalContentRef = useRef<HTMLDivElement>(null);
    const tabs = useMemo<TabViewItem[]>(
        () => [
            {
                key: 'community',
                icon: <CommunityIcon />,
                label:
                    unread.community > 0
                        ? `${t('notification.tabs.community')} (${unread.community})`
                        : t('notification.tabs.community'),
            },
            {
                key: 'system',
                icon: <ModerationIcon />,
                label:
                    unread.system > 0
                        ? `${t('notification.tabs.system')} (${unread.system})`
                        : t('notification.tabs.system'),
            },
        ],
        [t, unread.community, unread.system],
    );
    const activeFeed = feeds[activeCategory];
    const cards = useMemo(() => notificationCards(activeFeed.items), [activeFeed.items]);
    const hasMessages = cards.length > 0;
    useNearViewport({
        rootRef: notificationListRef,
        targetRef: loadMoreRef,
        enabled: Boolean(
            open &&
                sessionUser &&
                activeFeed.nextCursor &&
                !activeFeed.loading &&
                !activeFeed.loadingMore &&
                !activeFeed.error,
        ),
        onNear: () => void loadCategory(activeCategory, true),
    });
    useEffect(() => {
        if (!open || !sessionUser || activeFeed.loading || markingAll)
            return undefined;
        const list = notificationListRef.current;
        if (!list || typeof IntersectionObserver === 'undefined')
            return undefined;

        const unreadItems = new Map(
            cards
                .filter((item) => !item.readAt)
                .map((item) => [item.id, item]),
        );
        const visibilityObserver = createNotificationVisibilityObserver({
            root: list,
            onRead: (id) => {
                const item = unreadItems.get(id);
                if (item) handleRead(item);
            },
        });
        list.querySelectorAll<HTMLElement>(
            '[data-notification-id][data-unread="true"]',
        ).forEach((element) => {
            const id = element.dataset.notificationId;
            if (id && unreadItems.has(id))
                visibilityObserver.observe(element, id);
        });

        return () => visibilityObserver.disconnect();
    }, [
        activeCategory,
        cards,
        activeFeed.loading,
        handleRead,
        markingAll,
        open,
        sessionUser,
    ]);

    return (
        <Modal
            fontRuns={[{ faces: ['m'], text: '' }]}
            fontScope="background"
            open={open}
            size={isMobile ? 'full' : 'l'}
            onClose={onClose}
            onChange={onChange}
            title={t('notification.title')}
            icon={<NotificationIcon aria-hidden='true' />}
            iconScale={0.9}
            toolbar={(
                <TabView
                    appearance="panel"
                    items={tabs}
                    activeKey={activeCategory}
                    onChange={(key) => {
                        if (key === 'system' || key === 'community') setActiveCategory(key);
                    }}
                    quickAction={{
                        icon: <CheckAllIcon />,
                        label: t('notification.markAllRead'),
                        disabled: !sessionUser || unread.total === 0 || markingAll,
                        active: markingAll,
                        onClick: () => void handleMarkAll(),
                    }}
                    ariaLabel={t('notification.title')}
                    swipeTargetRef={modalContentRef}
                />
            )}
            contentRef={modalContentRef}
            scrollFades={false}
            contentClassName={`${styles.notifyContent} ${hasMessages ? styles.withMessages : ''}`}
        >
            <div className={styles.notifyRoot}>
                <Feed listRef={notificationListRef}>
                    {!sessionUser ? (
                        <NotificationEmptyState>
                            {interpolateSimpleNodes(
                                t('notification.guest'),
                                {
                                    account: (
                                        <button
                                            type='button'
                                            className={styles.emptyAction}
                                            onClick={handleOpenAuth}
                                        >
                                            {t('notification.account')}
                                        </button>
                                    ),
                                },
                            )}
                        </NotificationEmptyState>
                    ) : activeFeed.loading ? (
                        <p className={styles.statusState}>
                            {t('common.loading')}
                        </p>
                    ) : activeFeed.error &&
                      activeFeed.items.length === 0 ? (
                        <p className={styles.statusState}>
                            {t('notification.loadError')}
                        </p>
                    ) : activeFeed.items.length === 0 ? (
                        <NotificationEmptyState>
                            {t('notification.empty')}
                        </NotificationEmptyState>
                    ) : (
                        <>
                            {cards.map((item) => (
                                <NotificationCard
                                    key={item.id}
                                    item={item}
                                    active={open}
                                    expanded={expandedIds.has(item.id)}
                                    onToggle={handleToggle}
                                    onRead={handleRead}
                                    onNavigate={handleNavigate}
                                />
                            ))}
                            {activeFeed.nextCursor && (
                                <>
                                    <div ref={loadMoreRef} className={styles.loadMoreSentinel} aria-hidden='true' />
                                    <div className={styles.loadMore}>
                                        <EntryButton
                                            label={t(
                                                activeFeed.loadingMore
                                                    ? 'common.loading'
                                                    : 'notification.loadMore',
                                            )}
                                            disabled={activeFeed.loadingMore}
                                            onClick={() =>
                                                void loadCategory(activeCategory, true)
                                            }
                                        />
                                    </div>
                                </>
                            )}
                        </>
                    )}
                </Feed>

                <div className={styles.supportDivider}>
                    <span>{t('notification.support')}</span>
                </div>
                <nav
                    className={styles.socialLinks}
                    aria-label={t('notification.support')}
                >
                    {SOCIAL_LINKS.map((link) => {
                        const Icon = link.icon;
                        return (
                            <a
                                key={link.name}
                                href={link.url}
                                target='_blank'
                                rel='noopener noreferrer'
                                aria-label={`${t('notification.visit')} ${link.name}`}
                                data-platform={link.platform}
                            >
                                <Icon aria-hidden='true' />
                            </a>
                        );
                    })}
                </nav>
            </div>
        </Modal>
    );
};

export default React.memo(NotifyModal);
