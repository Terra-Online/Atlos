import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
    getAnnouncementLastRead,
    getAnnouncementLocaleCache,
    setAnnouncementLastRead,
    setAnnouncementLocaleCache,
} from '@/services/announcements/client';
import { deferred } from '../../../test-support/pages';
import { useAnnouncementFlow } from './useAnnFlow';

const locale = 'en-US';
const first = { id: 'A', date: '2026-11-29', title: 'First update', description: '', content: '' };
const next = { ...first, id: 'B', date: '2026-11-30', title: 'Next update' };

const metadata = (latestId: string) => Response.json({ latestId, version: latestId });

const serveAnnouncements = (latestId: string, body: unknown) => {
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(
        new URL(url).pathname.endsWith('/latest') ? metadata(latestId) : Response.json(body)
    )));
};

const goOffline = () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Network unavailable')));
    vi.spyOn(console, 'error').mockImplementation(() => {});
};

const checkAnnouncements = async () => {
    const hook = renderHook(() => useAnnouncementFlow(locale));
    await waitFor(() => expect(hook.result.current.announcementChecked).toBe(true));
    return hook;
};

const expectNoReadRecord = () => {
    expect(JSON.parse(localStorage.getItem('announcementState') ?? '{}')).not.toHaveProperty('lastRead');
};

beforeEach(() => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_ANNOUNCEMENT_API_BASE', '');
});

afterEach(() => {
    cleanup();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it('silently reads the first latest announcement and leaves a later announcement unread', async () => {
    serveAnnouncements(first.id, [first]);
    const initial = await checkAnnouncements();
    expect(initial.result.current.announcements).toEqual([first]);
    expect(initial.result.current.hasUnreadAnnouncement).toBe(false);
    expect(getAnnouncementLastRead()).toEqual({ id: first.id, date: first.date });
    initial.unmount();

    serveAnnouncements(next.id, [next, first]);
    const subsequent = await checkAnnouncements();
    expect(subsequent.result.current.announcements).toEqual([next, first]);
    expect(subsequent.result.current.hasUnreadAnnouncement).toBe(true);
    expect(getAnnouncementLastRead()).toEqual({ id: first.id, date: first.date });
});

it('seeds from the available list when metadata is newer and treats the new item as unread when it arrives', async () => {
    serveAnnouncements(next.id, [first]);
    const initial = await checkAnnouncements();
    expect(initial.result.current).toMatchObject({ announcements: [first], hasUnreadAnnouncement: false });
    expect(getAnnouncementLastRead()).toEqual({ id: first.id, date: first.date });
    expect(getAnnouncementLocaleCache(locale)).toEqual({ body: [first], latestId: first.id, version: next.id });
    initial.unmount();

    serveAnnouncements(next.id, [next, first]);
    const { result } = await checkAnnouncements();
    expect(result.current).toMatchObject({ announcements: [next, first], hasUnreadAnnouncement: true });
    expect(getAnnouncementLastRead()).toEqual({ id: first.id, date: first.date });
});

it('seeds a first-time read record from the cached list while offline', async () => {
    setAnnouncementLocaleCache(locale, { body: [first], latestId: first.id, version: 'first' });
    goOffline();

    const { result } = await checkAnnouncements();
    expect(result.current.announcements).toEqual([first]);
    expect(result.current.hasUnreadAnnouncement).toBe(false);
    expect(getAnnouncementLastRead()).toEqual({ id: first.id, date: first.date });
    expect(getAnnouncementLocaleCache(locale).body).toEqual([first]);
});

it('waits for an actual item when the list is empty but metadata names an announcement', async () => {
    setAnnouncementLocaleCache(locale, { body: [first], latestId: first.id, version: 'first' });
    serveAnnouncements(next.id, []);

    const initial = await checkAnnouncements();
    expect(initial.result.current).toMatchObject({ announcements: [], hasUnreadAnnouncement: false });
    expectNoReadRecord();
    expect(getAnnouncementLocaleCache(locale).body).toEqual([]);
    initial.unmount();

    serveAnnouncements(next.id, [next]);
    const { result } = await checkAnnouncements();
    expect(result.current).toMatchObject({ announcements: [next], hasUnreadAnnouncement: false });
    expect(getAnnouncementLastRead()).toEqual({ id: next.id, date: next.date });
});

it('leaves the read record absent when offline with cached metadata only', async () => {
    setAnnouncementLocaleCache(locale, { latestId: next.id, version: next.id });
    goOffline();

    const { result } = await checkAnnouncements();
    expect(result.current.announcements).toEqual([]);
    expect(result.current.announcementUnavailable).toBe(true);
    expect(result.current.hasUnreadAnnouncement).toBe(false);
    expectNoReadRecord();

    serveAnnouncements(next.id, [next]);
    act(() => result.current.retryAnnouncements());
    expect(result.current.announcementChecked).toBe(false);
    await waitFor(() => expect(result.current.announcementChecked).toBe(true));
    expect(result.current.announcementUnavailable).toBe(false);
    expect(result.current.announcements).toEqual([next]);
});

it('uses the existing cache when the list response is malformed', async () => {
    const cached = { body: [first], latestId: first.id, version: first.id };
    setAnnouncementLocaleCache(locale, cached);
    serveAnnouncements(next.id, { error: 'Service unavailable' });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const { result } = await checkAnnouncements();
    expect(result.current).toMatchObject({ announcements: [first], hasUnreadAnnouncement: false });
    expect(getAnnouncementLocaleCache(locale)).toEqual(cached);
    expect(getAnnouncementLastRead()).toEqual({ id: first.id, date: first.date });
});

it('compares latest against the migrated legacy read date', async () => {
    localStorage.setItem('announcement_last_read', first.date);
    serveAnnouncements(next.id, [next]);

    const { result } = await checkAnnouncements();
    expect(result.current.hasUnreadAnnouncement).toBe(true);
    expect(getAnnouncementLastRead()).toEqual({ id: null, date: first.date });
    expect(localStorage.getItem('announcement_last_read')).toBeNull();
});

it.each([false, true])('forces unread without changing the read record (already read: %s)', async (alreadyRead) => {
    window.history.replaceState(null, '', '/?annUnread=1');
    serveAnnouncements(first.id, [first]);
    if (alreadyRead) setAnnouncementLastRead(first);

    const { result } = await checkAnnouncements();
    expect(result.current.hasUnreadAnnouncement).toBe(true);
    if (alreadyRead) expect(getAnnouncementLastRead()).toEqual({ id: first.id, date: first.date });
    else expectNoReadRecord();
});

it.each([
    { scenario: 'a populated list', body: [first], debug: false },
    { scenario: 'an empty list in debug mode', body: [], debug: true },
    { scenario: 'a malformed list', body: { error: 'Service unavailable' }, debug: false },
])('ignores $scenario after switching between locales that share the English cache', async ({ body, debug }) => {
    if (debug) window.history.replaceState(null, '', '/?annUnread=1');
    const stale = deferred<Response>();
    const fetch = vi.fn()
        .mockResolvedValueOnce(metadata(first.id))
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValueOnce(metadata(next.id))
        .mockResolvedValueOnce(Response.json([next]));
    vi.stubGlobal('fetch', fetch);
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const hook = renderHook(({ language }) => useAnnouncementFlow(language), { initialProps: { language: locale } });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    window.history.replaceState(null, '', '/');
    hook.rerender({ language: 'fr-FR' });
    await waitFor(() => expect(hook.result.current.announcementChecked).toBe(true));
    expect(hook.result.current).toMatchObject({ announcements: [next], hasUnreadAnnouncement: false });

    await act(async () => {
        stale.resolve(Response.json(body));
        await stale.promise;
    });

    expect(hook.result.current).toMatchObject({ announcements: [next], hasUnreadAnnouncement: false });
    expect(getAnnouncementLocaleCache(locale)).toEqual({ body: [next], latestId: next.id, version: next.id });
    expect(getAnnouncementLastRead()).toEqual({ id: next.id, date: next.date });
    expect(logError).not.toHaveBeenCalled();
});

it('skips the list request when metadata arrives after unmount', async () => {
    const stale = deferred<Response>();
    const fetch = vi.fn()
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValueOnce(Response.json([first]));
    vi.stubGlobal('fetch', fetch);

    const { unmount } = renderHook(() => useAnnouncementFlow(locale));
    expect(fetch).toHaveBeenCalledOnce();
    unmount();
    await act(async () => {
        stale.resolve(metadata(first.id));
        await stale.promise;
    });

    expect(fetch).toHaveBeenCalledOnce();
    expect(getAnnouncementLocaleCache(locale)).toEqual({});
    expectNoReadRecord();
});
