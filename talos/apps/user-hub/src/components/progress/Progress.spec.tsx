import {
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HttpRequestError } from '@main/services/http/request';
import Progress from './Progress';

const api = vi.hoisted(() => ({
    getHistory: vi.fn(),
    snapshotIds: vi.fn(),
    restoreSnapshot: vi.fn(),
}));
vi.mock('../../api/progress', () => api);
vi.mock('../../api/client', () => ({ isUnauthorized: () => false }));
vi.mock('@main/store/auth', () => ({
    useAuthStore: { getState: () => ({ sessionUser: { uid: 'test' } }) },
}));
vi.mock('@hub/locale', () => ({
    useLocale: () => 'en-US',
    useTranslateUI: () => (key: string) => key.split('.').at(-1),
}));
vi.mock('./PointChange', () => ({
    default: ({ change }: { change: { id: string; added: boolean } }) => (
        <span>
            {change.added ? '+' : '-'}
            {change.id}
        </span>
    ),
}));
afterEach(() => {
    cleanup();
    vi.resetAllMocks();
});

const page = {
    revision: 'rev',
    markerIndexHash: 'hash',
    items: Array.from({ length: 50 }, (_, i) => ({
        version: 50 - i,
        source: 'auto',
        total: 2,
        added: 5,
        removed: 0,
    })),
};
async function start() {
    api.getHistory.mockResolvedValue(page);
    api.snapshotIds.mockImplementation((version: number) =>
        Promise.resolve({
            pointIds: ['same', String(version)],
            visible: version === 48 ? 0 : 2,
        }),
    );
    render(<Progress uid='test' onUnauthorized={vi.fn()} />);
    await screen.findByText('50');
}
it('windows 50 versions, keeps only the last two choices and compares older to newer', async () => {
    await start();
    expect(screen.queryByText('1')).toBeNull();
    expect(screen.getAllByRole('listitem').length).toBeLessThan(50);
    const rows = screen.getAllByRole('listitem');
    for (const index of [1, 0, 2])
        fireEvent.click(rows[index].querySelector('button')!);
    expect(rows[1].querySelector('button')?.getAttribute('aria-pressed')).toBe(
        'false',
    );
    await screen.findByText('+1');
    expect(rows[0].textContent).toContain('+1−1');
    expect(rows[2].textContent).not.toContain('+5');
    fireEvent.click(screen.getByRole('button', { name: 'compare' }));
    expect(screen.getByText('+50')).toBeTruthy();
    expect(screen.getByText('-48')).toBeTruthy();
    expect(api.restoreSnapshot).not.toHaveBeenCalled();
});
it('shows a read-only preview when no markers remain on the current map', async () => {
    await start();
    fireEvent.click(screen.getByText('48'));
    fireEvent.click(screen.getByRole('button', { name: 'restore' }));
    expect(await screen.findByText('readOnly')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'confirm' })).toBeNull();
    expect(api.restoreSnapshot).not.toHaveBeenCalled();
});
it('allows comparison to recover without a banner or stuck spinner', async () => {
    await start();
    api.snapshotIds.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByText('49'));
    fireEvent.click(screen.getByText('50'));
    await waitFor(() => expect(screen.queryByText('…')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'compare' }));
    expect(await screen.findByText('+50')).toBeTruthy();
    expect(api.restoreSnapshot).not.toHaveBeenCalled();
});
it('prevents a stale confirmation being retried', async () => {
    await start();
    api.restoreSnapshot.mockRejectedValue(new HttpRequestError('changed', 409));
    fireEvent.click(screen.getByText('49'));
    fireEvent.click(screen.getByRole('button', { name: 'restore' }));
    const confirm = await screen.findByRole('button', { name: 'confirm' });
    expect(api.restoreSnapshot).not.toHaveBeenCalled();
    // Try a second click as soon as the conflict starts a history refresh.
    api.getHistory.mockImplementationOnce(() => {
        confirm.click();
        return Promise.resolve(page);
    });
    fireEvent.click(confirm);
    await waitFor(() => expect(api.getHistory).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.restoreSnapshot).toHaveBeenCalledWith(
        page,
        49,
        expect.any(AbortSignal),
    );
    expect(confirm.isConnected).toBe(false);
    expect(api.restoreSnapshot).toHaveBeenCalledTimes(1);
});
