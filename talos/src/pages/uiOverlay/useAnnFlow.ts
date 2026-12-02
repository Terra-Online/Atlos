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
}

export const useAnnouncementFlow = (locale?: string): UseAnnouncementFlowResult => {
    const [announcements, setAnnouncements] = useState<AnnouncementApiItem[]>([]);
    const [hasUnreadAnnouncement, setHasUnreadAnnouncement] = useState(false);
    const [announcementChecked, setAnnouncementChecked] = useState(false);

    useEffect(() => {
        let cancelled = false;
        setAnnouncementChecked(false);

        const checkUnread = async () => {
            const debugMode = getAnnouncementDebugMode();
            const cache = getAnnouncementLocaleCache(locale);
            const cachedAnnouncements = cache.body ?? [];

            try {
                const latestMeta = await fetchAnnouncementLatestMeta(locale);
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
                    data = await fetchAnnouncements(locale, remoteVersion, { throwOnUnavailable: true });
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

                setAnnouncements(cachedAnnouncements);
                const latestItem = cachedAnnouncements[0];
                const cachedLatestId = latestItem?.id ?? cache.latestId ?? null;
                setHasUnreadAnnouncement(getHasUnreadAnnouncement(cachedLatestId, latestItem, debugMode));
                console.error('Failed to check announcements:', error);
            } finally {
                if (!cancelled) {
                    setAnnouncementChecked(true);
                }
            }
        };

        void checkUnread();

        return () => {
            cancelled = true;
        };
    }, [locale]);

    return {
        announcements,
        hasUnreadAnnouncement,
        setHasUnreadAnnouncement,
        announcementChecked,
    };
};
