import { afterEach, expect, it, vi } from 'vitest';
import { fetchAnnouncementLatestMeta, fetchAnnouncements, getAnnouncementApiBase } from './client';

const remote = 'https://blog.opendfieldmap.org';
const local = 'http://localhost:3000';

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

it('tries only the remote API in production after request failures', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_ANNOUNCEMENT_API_BASE', '');
    const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Partial<Response>>>().mockRejectedValue(
        new Error('offline'),
    );
    vi.stubGlobal('fetch', fetch);

    expect(getAnnouncementApiBase()).toBe(remote);
    expect(await fetchAnnouncementLatestMeta('en-US')).toBeNull();
    expect(await fetchAnnouncements('en-US')).toEqual([]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${remote}/api/en/announcements/latest`,
        `${remote}/api/en/announcements`,
    ]);
});

it('uses the development server only in development when configured', async () => {
    vi.stubEnv('VITE_ANNOUNCEMENT_API_BASE', `${local}/`);
    vi.stubEnv('DEV', false);
    expect(getAnnouncementApiBase()).toBe(remote);

    vi.stubEnv('DEV', true);
    expect(getAnnouncementApiBase()).toBe(local);
    vi.stubEnv('VITE_ANNOUNCEMENT_API_BASE', remote);
    const fetch = vi
        .fn<(url: string, init?: RequestInit) => Promise<Partial<Response>>>()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ latestId: 'latest', version: '1' }),
        });
    vi.stubGlobal('fetch', fetch);

    expect(await fetchAnnouncementLatestMeta('en-US')).toMatchObject({ latestId: 'latest' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${remote}/api/en/announcements/latest`,
        `${local}/api/en/announcements/latest`,
    ]);
});
