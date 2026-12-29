import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReleaseBanner from './releaseBanner';

vi.mock('@/locale', () => ({ useTranslateUI: () => (key: string) => ({
    'common.releaseAvailable': '新版本已发布。', 'common.reload': '刷新',
})[key] }));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document }));

const page = (app: string, version: string) => (
    `<script type="module" src="/${app}/assets/fonts.js"></script>` +
    `<script type="module" src="/${app}/assets/entry-${version}.js"></script>`
);
const notify = (event: string) => act(async () => {
    window.dispatchEvent(new Event(event));
    await Promise.resolve();
});

afterEach(() => {
    cleanup();
    document.head.querySelectorAll('script[type="module"]').forEach((script) => script.remove());
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('keeps a single translated refresh action for a changed app entry', async () => {
    vi.stubEnv('PROD', true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.useFakeTimers();
    document.head.insertAdjacentHTML('beforeend', page('intel', 'old'));
    const fetchPage = vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(
        new Response(page('intel', 'new'), { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    ));
    vi.stubGlobal('fetch', fetchPage);
    render(<ReleaseBanner entry="/intel/" />);
    await notify('vite:preloadError');
    await act(() => vi.advanceTimersByTimeAsync(34));
    expect(fetchPage).toHaveBeenCalledExactlyOnceWith(new URL('/intel/', window.location.origin), expect.objectContaining({ cache: 'no-store' }));
    expect(screen.getByRole('status').textContent).toBe('新版本已发布。');
    const reload = screen.getByRole('button', { name: '刷新' });
    expect(screen.getAllByRole('button')).toEqual([reload]);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchPage).toHaveBeenCalledOnce();
    await notify('focus');
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: '刷新' })).toBe(reload);
});

it('skips offline checks and ignores unchanged releases, ordinary 404s, and different apps', async () => {
    vi.stubEnv('PROD', true);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    vi.useFakeTimers();
    document.head.insertAdjacentHTML('beforeend', page('me', 'same'));
    const fetchPage = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(page('me', 'same'), { headers: { 'Content-Type': 'text/html' } }))
        .mockResolvedValueOnce(new Response(page('me', 'other'), { status: 404, headers: { 'Content-Type': 'text/html' } }))
        .mockResolvedValueOnce(new Response(page('intel', 'different'), { headers: { 'Content-Type': 'text/html' } }));
    vi.stubGlobal('fetch', fetchPage);
    render(<ReleaseBanner entry="/me/" />);
    await notify('vite:preloadError');
    expect(fetchPage).not.toHaveBeenCalled();
    online.mockReturnValue(true);
    for (const event of ['online', 'focus', 'vite:preloadError']) {
        await notify(event);
        expect(screen.queryByRole('status')).toBeNull();
        await act(() => vi.advanceTimersByTimeAsync(60_000));
    }
    expect(fetchPage).toHaveBeenCalledTimes(3);
});
