import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installPopover } from '../../../test-support/browser';
import GuideIcon from '@/assets/logos/guide.svg?react';
import LoginIcon from '@/assets/logos/login.svg?react';
import SubmitIcon from '@/assets/logos/submit.svg?react';
import { HeadBar, HeadItem } from '@/component/shared/siteShell/headBar/headBar';
import type { UGCImage } from '@/services/ugc/client';
import Viewer from './viewer';

vi.mock('@/locale', () => ({ useLocale: () => 'en-US', useTranslateUI: () => (key: string) => key }));
vi.mock('@/locale/fontLoader', () => ({ registerFontRegion: () => ({ update() {}, stop() {} }) }));
vi.mock('@/platform/device', async (original) => ({
    ...await original<typeof import('@/platform/device')>(),
    useDevice: () => ({ isMobile: false }),
}));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document, getAppDocument: () => document, subscribePictureInPictureState: () => () => {} }));

// Distinct metadata catches a carousel that changes only its image pixels.
const images: UGCImage[] = [
    { id: 'first', markerId: 'point', url: '/first.webp', content: 'First image', author: { nickname: 'Alice', publicUid: '42' }, createdAt: '2026-01-01T00:00:00Z', upvoteCount: 3, upvoted: true },
    { id: 'second', markerId: 'point', url: '/second.webp', content: 'Second image', author: { nickname: 'Bob', publicUid: '43' }, createdAt: '2026-02-01T00:00:00Z', upvoteCount: 7, flagged: true, status: 'flagged' },
];
let popover: ReturnType<typeof installPopover>;
beforeEach(() => { vi.useFakeTimers(); popover = installPopover(); });
afterEach(() => { cleanup(); popover.restore(); vi.restoreAllMocks(); vi.useRealTimers(); });

it('opens the real Viewer icons alongside HeadBar without injecting an SVG stylesheet', () => {
    const page = (open: boolean) => (
        <>
            <HeadBar>
                <HeadItem icon={LoginIcon} ariaLabel="Sign in" />
                <HeadItem icon={SubmitIcon} ariaLabel="Submit" />
                <HeadItem icon={GuideIcon} ariaLabel="Guide" />
            </HeadBar>
            <Viewer open={open} imageUrl="/one.webp" alt="One" onClose={() => {}} />
        </>
    );

    const view = render(page(false));
    expect(screen.queryByRole('button', { name: 'Upvote' })).toBeNull();
    view.rerender(page(true));

    for (const name of ['Sign in', 'Submit', 'Guide', 'Upvote', 'Flag', 'Share']) {
        expect(screen.getByRole('button', { name }).querySelector('svg')).not.toBeNull();
    }
    expect(document.querySelectorAll('svg style')).toHaveLength(0);
});

it('keeps carousel selection, metadata and image loading state in step through the owner', () => {
    const change = vi.fn();
    function Page() {
        const [selected, setSelected] = useState('first');
        return <Viewer open imageUrl="/fallback.webp" alt="Fallback" images={images} selectedImageId={selected} onSelectedImageIdChange={(id) => { change(id); setSelected(id); }} onClose={() => {}} />;
    }
    render(<Page />);
    const first = screen.getByRole('img', { name: 'First image' });
    expect(first.getAttribute('src')).toBe('/first.webp');
    expect(first.dataset.loaded).toBe('false');
    fireEvent.load(first);
    expect(first.dataset.loaded).toBe('true');
    expect(screen.getByText('Alice')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Upvote' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' });
    const next = screen.getByRole('img', { name: 'Second image' });
    expect(change).toHaveBeenLastCalledWith('second');
    expect(next.dataset.loaded).toBe('false');
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.queryByText('Alice')).toBeNull();
    expect(screen.getByRole('button', { name: 'Upvote' }).querySelector('span')?.textContent).toBe('7');
    expect(screen.getByRole('button', { name: 'Flag' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' });
    expect(change).toHaveBeenLastCalledWith('first');
    expect(screen.getByRole('dialog', { name: 'First image' })).toBeTruthy();
});

it('switches through native arrow buttons and keeps image clicks inside the viewer', () => {
    const change = vi.fn();
    const close = vi.fn();
    render(<Viewer open imageUrl="" alt="Fallback" images={images} selectedImageId="first" onSelectedImageIdChange={change} onClose={close} />);
    fireEvent.click(screen.getByRole('img', { name: 'First image' }));
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Next image' }));
    expect(change).toHaveBeenCalledExactlyOnceWith('second');
    fireEvent.click(screen.getByRole('button', { name: 'Previous image' }));
    expect(change).toHaveBeenCalledTimes(2);
    expect(change).toHaveBeenLastCalledWith('second');
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    expect(close).toHaveBeenCalledOnce();
});

it('gates actions by permissions, pending state and callbacks without losing action targets', () => {
    const callbacks = { onToggleUpvote: vi.fn(), onToggleFlag: vi.fn(), onShare: vi.fn(), onDelete: vi.fn(), onDeleteBlur: vi.fn(), onRequestUpload: vi.fn() };
    const view = render(<Viewer open imageUrl="/one.webp" alt="One" canDelete canAppendUpload {...callbacks} onClose={() => {}} />);
    for (const name of ['Upvote', 'Flag', 'Share', 'common.delete', 'detail.viewer.uploadAno']) fireEvent.click(screen.getByRole('button', { name }));
    for (const callback of Object.values(callbacks).filter((fn) => fn !== callbacks.onDeleteBlur)) expect(callback).toHaveBeenCalledOnce();
    fireEvent.blur(screen.getByRole('button', { name: 'common.delete' }));
    expect(callbacks.onDeleteBlur).toHaveBeenCalledOnce();
    view.rerender(<Viewer open imageUrl="/one.webp" alt="One" canFlag={false} canDelete actionPending deleteConfirming shareCopied onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Flag' })).toBeNull();
    for (const name of ['Upvote', 'Share', 'common.confirmAgain', 'detail.viewer.uploadAno']) expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
    view.rerender(<Viewer open imageUrl="/one.webp" alt="One" canDelete ownerActionsOnly onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Upvote' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
    expect(screen.getByRole('button', { name: 'common.delete' })).toBeTruthy();
});

it('uses fallback metadata for a single image and cancels an interrupted exit', async () => {
    const view = render(<Viewer open imageUrl="/one.webp" alt="One" onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Next image' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Previous image' })).toBeNull();
    expect(screen.getAllByText('--')).toHaveLength(3);
    const dialog = screen.getByRole('dialog');
    view.rerender(<Viewer open={false} imageUrl="/one.webp" alt="One" onClose={() => {}} />);
    expect(dialog.parentElement?.hasAttribute('inert')).toBe(true);
    await act(() => vi.advanceTimersByTime(100));
    view.rerender(<Viewer open imageUrl="/one.webp" alt="One" onClose={() => {}} />);
    await act(() => vi.advanceTimersByTime(400));
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog.parentElement?.hasAttribute('inert')).toBe(false);
});
