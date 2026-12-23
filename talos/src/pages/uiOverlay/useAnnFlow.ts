import { type Dispatch, type SetStateAction, useEffect, useState } from 'react';
import {
    type AnnouncementApiItem,
    type AnnouncementDebugMode,
    fetchAnnouncementLatestMeta,
    fetchAnnouncements,
    getAnnouncementDebugMode,
    getAnnouncementLastRead,
    getAnnouncementLocaleCache,
    setAnnouncementLastRead,
    setAnnouncementLocaleCache,
} from '@/services/announcements/client';

const getHasUnreadAnnouncement = (
    latestId: string | null,
    latestItem: AnnouncementApiItem | undefined,
    debugMode: AnnouncementDebugMode,
): boolean => {
    if (debugMode === 'force-unread') return true;

    const lastRead = getAnnouncementLastRead();
    if (!lastRead.id && !lastRead.date) {
        if (latestItem) {
            setAnnouncementLastRead({ id: latestItem.id, date: latestItem.date });
        }
        return false;
    }

    const latestDate = latestItem?.date;
    const lastReadId = lastRead.id;
    if (latestId) {
        if (lastReadId) {
            return lastReadId !== latestId;
        }
        const lastReadDate = lastRead.date;
        if (lastReadDate && latestDate) {
            return new Date(latestDate) > new Date(lastReadDate);
        }
        return true;
    }

    const lastReadDate = lastRead.date;
    if (!lastReadDate || !latestDate) {
        return false;
    }
    return new Date(latestDate) > new Date(lastReadDate);
};

interface UseAnnouncementFlowResult {
    announcements: AnnouncementApiItem[];
    hasUnreadAnnouncement: boolean;
    setHasUnreadAnnouncement: Dispatch<SetStateAction<boolean>>;
    announcementChecked: boolean;
    announcementUnavailable: boolean;
    retryAnnouncements: () => void;
}

export const useAnnouncementFlow = (locale?: string): UseAnnouncementFlowResult => {
    const [announcements, setAnnouncements] = useState<AnnouncementApiItem[]>([]);
    const [hasUnreadAnnouncement, setHasUnreadAnnouncement] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [completed, setCompleted] = useState<{ locale?: string; attempt: number; unavailable: boolean }>();
    const checked = completed?.attempt === attempt && completed.locale === locale;

    useEffect(() => {
        let cancelled = false;

        const checkUnread = async () => {
            const debugMode = getAnnouncementDebugMode();
            const cache = getAnnouncementLocaleCache(locale);
            const cachedAnnouncements = cache.body ?? [];
            const signal = AbortSignal.timeout(12000);
            let unavailable = false;

            try {
                const latestMeta = await fetchAnnouncementLatestMeta(locale, signal);
                if (cancelled) return;

                const remoteLatestId = latestMeta?.latestId ?? null;
                const remoteVersion = latestMeta?.version ?? '';
                const localLatestId = cache.latestId ?? null;
                const localVersion = cache.version ?? '';
                const canUseCachedBody = !!remoteLatestId
                    && remoteLatestId === localLatestId
                    && !!remoteVersion
                    && remoteVersion === localVersion
                    && cachedAnnouncements.length > 0;

                let data = cachedAnnouncements;
                if (!canUseCachedBody) {
                    data = await fetchAnnouncements(locale, remoteVersion, { throwOnUnavailable: true, signal });
                    if (cancelled) return;

                    setAnnouncementLocaleCache(locale, {
                        body: data,
                        latestId: data[0]?.id ?? remoteLatestId,
                        version: remoteVersion,
                    });
                }

                setAnnouncements(data);
                const latestItem = data[0];
                const effectiveLatestId = remoteLatestId ?? latestItem?.id ?? null;
                setHasUnreadAnnouncement(getHasUnreadAnnouncement(effectiveLatestId, latestItem, debugMode));
            } catch (error) {
                if (cancelled) return;

                unavailable = cachedAnnouncements.length === 0;
                setAnnouncements(cachedAnnouncements);
                const latestItem = cachedAnnouncements[0];
                const cachedLatestId = latestItem?.id ?? cache.latestId ?? null;
                setHasUnreadAnnouncement(getHasUnreadAnnouncement(cachedLatestId, latestItem, debugMode));
                console.error('Failed to check announcements:', error);
            } finally {
                if (!cancelled) {
                    setCompleted({ locale, attempt, unavailable });
                }
            }
        };

        void checkUnread();

        return () => {
            cancelled = true;
        };
    }, [locale, attempt]);

    return {
        announcements,
        hasUnreadAnnouncement: checked && hasUnreadAnnouncement,
        setHasUnreadAnnouncement,
        announcementChecked: checked,
        announcementUnavailable: checked && completed.unavailable,
        retryAnnouncements: () => setAttempt((value) => value + 1),
    };
};
