import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchAnnouncementLatestMeta, fetchAnnouncements, getAnnouncementApiBase } from './client';

const remote = 'https://blog.opendfieldmap.org';
const local = 'http://localhost:3000';

beforeEach(() => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_ANNOUNCEMENT_API_BASE', '');
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

it('tries only the remote API in production after request failures', async () => {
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

it.each([
    [true, local],
    [false, remote],
])('uses the correct image origin when DEV is %s', async (isDev, imageBase) => {
    vi.stubEnv('DEV', isDev);
    vi.stubEnv('VITE_ANNOUNCEMENT_API_BASE', local);
    const image = '/blogs/announcements/26Nov/fig1.webp';
    const external = '![External](https://example.org/blogs/figure.webp)';
    const article = `[Read on the Blog](${remote}/blogs/announcements/update)`;
    const content = `![Figure](${remote}${image})\n<img src='${remote}${image}'>\n${external}\n${article}`;
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json([{ id: 'latest', title: 'Update', content }]))));

    await expect(fetchAnnouncements('en-US')).resolves.toMatchObject([{
        content: `![Figure](${imageBase}${image})\n<img src='${imageBase}${image}'>\n${external}\n${article}`,
    }]);
});

it.each([
    ['an error object', { error: 'Service unavailable' }],
    ['a malformed list shape', { announcements: null }],
    ['a non-empty list with no usable items', [null, { id: 'missing-title' }]],
])('treats %s as unavailable for strict callers', async (_name, body) => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(body))));

    await expect(fetchAnnouncements('en-US', undefined, { throwOnUnavailable: true }))
        .rejects.toThrow('Announcement list unavailable');
    await expect(fetchAnnouncements('en-US')).resolves.toEqual([]);
});

it('accepts a valid empty array even if a fallback response is malformed', async () => {
    const fetch = vi.fn<(url: string) => Promise<Response>>()
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json({ error: 'Service unavailable' }));
    vi.stubGlobal('fetch', fetch);

    await expect(fetchAnnouncements('ja-JP', undefined, { throwOnUnavailable: true })).resolves.toEqual([]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${remote}/api/ja/announcements`,
        `${remote}/api/en/announcements`,
    ]);
});

it('falls back from a malformed localized list and keeps usable English items', async () => {
    const item = { id: 'latest', title: 'Update' };
    const fetch = vi.fn<(url: string) => Promise<Response>>()
        .mockResolvedValueOnce(Response.json([{ title: 'Missing ID' }]))
        .mockResolvedValueOnce(Response.json([null, item]));
    vi.stubGlobal('fetch', fetch);

    await expect(fetchAnnouncements('ja-JP', '2', { throwOnUnavailable: true }))
        .resolves.toEqual([{ ...item, description: '', content: '' }]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        `${remote}/api/ja/announcements?v=2`,
        `${remote}/api/en/announcements?v=2`,
    ]);
});
