import { parseTimestamp } from '@/lib/format/time';
import type { NotificationItem, NotificationTarget } from '@/services/notifications/client';

export type CardItem = NotificationItem & { memberIds?: string[] };

const MINUTE = 60_000;

const groupId = (item: NotificationItem): string | null => {
    // Older servers already decide which messages share a card.
    if (!item.projectedAt || item.isMultiMsg) return null;
    const createdAt = parseTimestamp(item.createdAt);
    if (!createdAt) return null;

    let subject: unknown;
    let windowMs = MINUTE;
    switch (item.type) {
        case 'community.comment.vote':
            subject = item.target.submissionId;
            windowMs = 6 * 60 * MINUTE;
            break;
        case 'community.comment.reply':
            subject = item.target.parentSubmissionId;
            break;
        case 'system.submission.approved':
        case 'system.submission.needs_review':
            subject = item.payload.kind;
            break;
        default:
            return null;
    }
    if (typeof subject !== 'string' || !subject) return null;
    // Fixed time windows keep the card ID stable when an older page or late event arrives.
    return `group:${JSON.stringify([item.type, subject, Math.floor(createdAt.getTime() / windowMs)])}`;
};

const sharedTarget = (items: NotificationItem[]): NotificationTarget => {
    const target = { ...items[0].target };
    for (const field of Object.keys(target) as (keyof NotificationTarget)[]) {
        if (items.some((item) => item.target[field] !== target[field])) target[field] = null;
    }
    return target;
};

export function notificationCards(items: NotificationItem[]): CardItem[] {
    const groups = new Map<string, NotificationItem[]>();
    for (const item of items) {
        const id = groupId(item) ?? item.id;
        const group = groups.get(id);
        if (group) group.push(item);
        else groups.set(id, [item]);
    }

    return Array.from(groups, ([id, members]) => {
        const first = members[0];
        if (members.length === 1) {
            return id === first.id ? first : { ...first, id, memberIds: [first.id] };
        }

        // The feed is newest-first. The expanded card lists its events oldest-first.
        return {
            ...first,
            id,
            memberIds: members.filter((item) => !item.readAt).map((item) => item.id),
            target: sharedTarget(members),
            readAt: members.every((item) => item.readAt) ? first.readAt : null,
            isMultiMsg: true,
            messages: [...members].reverse(),
        };
    });
}
