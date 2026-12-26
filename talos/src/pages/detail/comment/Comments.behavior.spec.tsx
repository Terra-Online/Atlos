import userEvent from '@testing-library/user-event';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Comments from './Comments';
import { useAuthStore } from '@/store/auth';
import { useMarkerStore } from '@/store/marker';
import type { IMarkerData } from '@/data/marker';
import type { submitUGCComment, UGCComment, UGCCommentSubmission } from '@/services/ugc/client';
import { UGCClientError } from '@/services/ugc/error';
import { installPopover, installResizeObserver } from '../../../../test-support/browser';
import { deferred } from '../../../../test-support/pages';

const api = vi.hoisted(() => ({ t: (key: string) => key, list: vi.fn(), context: vi.fn(), submit: vi.fn<typeof submitUGCComment>(), edit: vi.fn(), vote: vi.fn(), flag: vi.fn(), auth: vi.fn() }));
vi.mock('@/locale', async () => {
    const { default: labels } = await import('@/locale/data/ui/en-US.json');
    const t = (key: string) => key === 'detail.comments.replySummary' ? labels.detail.comments.replySummary : api.t(key);
    return { useTranslateUI: () => t, useLocale: () => 'en-US', getProjectLangNameKey: () => '' };
});
vi.mock('@/locale/useFontRegion', () => ({ useFontRegion: () => () => {} }));
vi.mock('@/locale/fontLoader', () => ({ registerFontRegion: () => ({ update: () => {}, stop: () => {} }) }));
vi.mock('@/platform/pictureInPicture', () => ({ useAppDocument: () => document, getAppDocument: () => document, subscribePictureInPictureState: () => () => {} }));
vi.mock('@/component/effects/AdaptiveLinearBlur', () => ({ default: () => null }));
vi.mock('@/component/shared/account/authEvents', () => ({ openOemAuthModal: api.auth }));
vi.mock('@/pages/detail/comment/useAutoTrans', () => ({ useAutoTrans: () => {} }));
vi.mock('@/pages/detail/comment/useTrans', () => ({ useTrans: () => () => {} }));
vi.mock('@/services/routing', () => ({ generatePointShareUrl: () => 'https://example.test/comment' }));
vi.mock('@/services/ugc/client', async (original) => ({ ...await original<typeof import('@/services/ugc/client')>(), listUGCComments: api.list, getUGCCommentById: api.context, submitUGCComment: api.submit, editUGCComment: api.edit, voteUGCComment: api.vote, toggleUGCCommentFlag: api.flag, invalidateUGCCommentCache: () => {} }));
const auth = useAuthStore.getState(), markers = useMarkerStore.getState();
const scrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
let serial = 0;
let popover: ReturnType<typeof installPopover>;
const point = (): IMarkerData => ({ id: `comment-ui-${++serial}`, type: 'crate_ii', subregId: 'VL_1', pos: [0, 0], x: 0, y: 0, z: 0, tier: 0 });
const comment = (markerId: string, own = false): UGCComment => ({ type: 'comment', id: `comment-${markerId}`, markerId, snapshotId: 'original-snapshot', content: 'Original comment', parentId: null, depth: 0, replies: [], score: 2, replyCount: 0, viewerVote: 0, status: 'active', createdAt: '2026-10-27T00:00:00Z', author: { publicUid: own ? 'a' : 'other', nickname: own ? 'A' : 'Other' } });
beforeEach(() => {
    vi.clearAllMocks(); installResizeObserver(); useAuthStore.setState({ sessionUser: { uid: 'a', nickname: 'A' } }); useMarkerStore.setState({ commentOpenRequest: null }); api.list.mockResolvedValue([]); api.vote.mockRejectedValue(new Error('offline')); api.flag.mockResolvedValue({ flagged: true });
    popover = installPopover();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: () => {} });
});
afterEach(() => { cleanup(); popover.restore(); useAuthStore.setState(auth, true); useMarkerStore.setState(markers, true); if (scrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollTo); else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo'); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const type = async (text: string) => {
    const editor = await screen.findByRole('textbox', {}, { timeout: 10_000 });
    await act(() => {
        editor.focus();
        return Promise.resolve();
    });
    const range = document.createRange();
    range.selectNodeContents(editor.querySelector('p') ?? editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent(document, new Event('selectionchange'));
    fireEvent.paste(editor, { clipboardData: { getData: () => text } });
    // Lexical can paint the paste before React enables submission for the new draft.
    await waitFor(() => {
        expect(editor.textContent).toBe(text);
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'detail.comments.submit' }).disabled).toBe(false);
    });
    return editor;
};

it('requires authentication for submission, then shows optimistic content and removes it with an actionable failure', async () => {
    useAuthStore.setState({ sessionUser: null }); const marker = point(); render(<Comments point={marker} pointName="Crate" />); await type('Hello map');
    fireEvent.click(screen.getByRole('button', { name: 'detail.comments.submit' })); expect(api.auth).toHaveBeenCalledExactlyOnceWith('login'); expect(api.submit).not.toHaveBeenCalled();
    act(() => { useAuthStore.setState({ sessionUser: { uid: 'a', nickname: 'A' } }); });
    // Account changes own their draft lifecycle; enter the authenticated draft.
    const editor = await screen.findByRole('textbox');
    if (editor.textContent !== 'Hello map') await type('Hello map');
    const pending = deferred<UGCCommentSubmission>(); api.submit.mockReturnValue(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: 'detail.comments.submit' }));
    expect(api.submit).toHaveBeenCalledExactlyOnceWith(marker, 'Hello map', null);
    expect(document.querySelector('[data-comment-id^="local-comment:"]')?.textContent).toContain('Hello map');
    await act(async () => { pending.reject(new Error('offline')); await pending.promise.catch(() => {}); });
    expect(document.querySelector('[data-comment-id^="local-comment:"]')).toBeNull(); expect(screen.getByText('detail.comments.submitFailed')).toBeTruthy();
});

it('submits a reply with the actual parent, clears its quote, and keeps a pending reply in the rendered tree', async () => {
    const marker = point(), original = comment(marker.id); api.list.mockResolvedValue([original]); api.submit.mockResolvedValue({ id: 'reply-result', markerId: marker.id, parentId: original.id, depth: 1, status: 'pending_audit', snapshotId: 's' });
    render(<Comments point={marker} pointName="Crate" />); await screen.findByText('Original comment'); fireEvent.click(screen.getByRole('button', { name: 'detail.comments.reply' }));
    await type('A reply'); fireEvent.click(screen.getByRole('button', { name: 'detail.comments.submit' }));
    await waitFor(() => expect(document.querySelector('[data-comment-id="reply-result"]')).toBeTruthy());
    expect(api.submit).toHaveBeenCalledExactlyOnceWith(marker, 'A reply', original.id);
    expect(document.querySelector('[data-comment-input]')?.getAttribute('data-replying')).toBe('false');
    expect(document.querySelector('[data-comment-id="reply-result"]')?.getAttribute('style')).toContain('--comment-display-depth: 1');
});

it('keeps a rate-limited screenshot reply draft and completes its retry through a same-account refresh', async () => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:solution',
        revokeObjectURL: vi.fn(),
    }));
    const marker = point();
    const original = comment(marker.id);
    api.list.mockResolvedValue([original]);
    const retry = deferred<UGCCommentSubmission>();
    api.submit.mockRejectedValueOnce(new UGCClientError('Too many requests', 'rateLimited', 429))
        .mockReturnValueOnce(retry.promise);
    const submission: UGCCommentSubmission = {
        id: 'screenshot-reply',
        markerId: marker.id,
        parentId: original.id,
        depth: 1,
        status: 'pending_openai',
        snapshotId: 'screenshot-snapshot',
        attachments: [{ id: 'answer', sourceSizeBytes: 5, spoiler: true }],
    };
    const { container } = render(<Comments point={marker} pointName="Crate" />);
    await screen.findByText('Original comment');
    fireEvent.click(screen.getByRole('button', { name: 'detail.comments.reply' }));
    const editor = await type('Circuit solution');
    const file = new File(['image'], 'solution.webp', { type: 'image/webp' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    const spoiler = screen.getByRole('checkbox', { name: 'detail.comments.markScreenshotSpoiler' });
    expect(spoiler.matches(':checked')).toBe(false);
    fireEvent.click(spoiler);
    const submit = screen.getByRole('button', { name: 'detail.comments.submit' });
    fireEvent.click(submit);
    await screen.findByText('detail.errors.rateLimited');
    expect(editor.textContent).toBe('Circuit solution');
    expect(spoiler.matches(':checked')).toBe(true);
    fireEvent.click(submit);
    act(() => useAuthStore.getState().updateSessionUser({ uid: 'a', nickname: 'Updated name' }));
    await act(async () => { retry.resolve(submission); await retry.promise; });

    const reveal = await screen.findByRole('button', { name: 'detail.comments.revealScreenshot' });
    await waitFor(() => expect(editor.textContent).toBe(''));
    expect(screen.queryByRole('checkbox', { name: 'detail.comments.markScreenshotSpoiler' })).toBeNull();
    expect(submit.hasAttribute('disabled')).toBe(true);
    expect(api.submit).toHaveBeenCalledTimes(2);
    const clientRequestId = api.submit.mock.calls[0][3]?.clientRequestId;
    expect(clientRequestId).toMatch(/^[\da-f-]{36}$/i);
    const firstDraft = api.submit.mock.calls[0][3];
    expect(firstDraft?.attachments).toMatchObject([{ file, spoiler: true }]);
    expect(api.submit).toHaveBeenLastCalledWith(marker, 'Circuit solution', original.id, firstDraft);
    expect(reveal.getAttribute('aria-expanded')).toBe('false');
    expect(reveal.querySelector('img')?.getAttribute('aria-hidden')).toBe('true');
    expect(reveal.textContent).toBe('detail.comments.revealScreenshot');
    expect(screen.queryByRole('img', { name: 'detail.comments.screenshot' })).toBeNull();
    reveal.focus();
    act(() => { userEvent.keyboard('{Enter}'); });
    expect(reveal.getAttribute('aria-expanded')).toBe('true');
    const shown = screen.getByRole('img', { name: 'detail.comments.screenshot' });
    expect(shown.getAttribute('aria-hidden')).toBe('false');
    expect(shown.getAttribute('src'))
        .toContain('/comments/screenshot-reply/snapshots/screenshot-snapshot/attachments/answer');
    fireEvent.click(shown);
    const dialog = await screen.findByRole('dialog', { name: 'detail.comments.screenshot' });
    expect(within(dialog).queryByRole('button')).toBeNull();
});

it('browses just the selected comment with attribution and keeps each spoiler covered until revealed', async () => {
    const marker = point();
    const original = comment(marker.id);
    original.attachments = ['first', 'second', 'solution'].map(id => ({
        id, sourceSizeBytes: 5, spoiler: id === 'solution',
    }));
    api.list.mockResolvedValue([original, {
        ...comment(marker.id, true), id: 'another', snapshotId: 'another-version',
        attachments: [{ id: 'unrelated', sourceSizeBytes: 5, spoiler: false }],
    }]);
    render(<Comments point={marker} pointName="Crate" />);
    const thumbnails = await screen.findAllByRole('img', { name: 'detail.comments.screenshot' });
    const second = thumbnails.find(img => img.getAttribute('src')?.endsWith('/attachments/second'))!;
    const spoiler = screen.getByRole('button', { name: 'detail.comments.revealScreenshot' });
    fireEvent.click(second);
    const dialog = await screen.findByRole('dialog', { name: 'detail.comments.screenshot' });
    const viewer = within(dialog);
    const source = () => viewer.getByRole('img').getAttribute('src');
    expect(source()).toBe(second.getAttribute('src'));
    expect(viewer.getByText('Other')).toBeTruthy();
    expect(viewer.getByText('OEM ID')).toBeTruthy();
    expect(viewer.getByText('other')).toBeTruthy();
    expect(viewer.getByLabelText(/detail.viewer.uploadedAt .*2026/)).toBeTruthy();
    expect(viewer.getAllByRole('button')).toHaveLength(2);
    const next = viewer.getByRole('button', { name: 'Next image' });
    fireEvent.click(next);
    expect(viewer.queryByRole('img')).toBeNull();
    const reveal = viewer.getByRole('button', { name: 'detail.comments.revealScreenshot' });
    reveal.focus();
    fireEvent.keyDown(reveal, { key: 'ArrowRight' });
    expect(source()).toContain('/original-snapshot/attachments/first');
    expect(viewer.getByText('other')).toBeTruthy();
    expect(spoiler.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(dialog);
    fireEvent.click(viewer.getByRole('button', { name: 'Previous image' }));
    fireEvent.click(viewer.getByRole('button', { name: 'detail.comments.revealScreenshot' }));
    expect(source()).toContain('/original-snapshot/attachments/solution');
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    expect(source()).toBe(second.getAttribute('src'));
    fireEvent.click(next);
    expect(source()).toContain('/original-snapshot/attachments/solution');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(spoiler.getAttribute('aria-expanded')).toBe('true');
});

it('shows the filename after a HEIC preview fails and gives a changed draft a fresh request ID', async () => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:heic',
        revokeObjectURL: vi.fn(),
    }));
    api.submit.mockRejectedValue(new UGCClientError('Unavailable', 'uploadNetwork'));
    const { container } = render(<Comments point={point()} pointName="Crate" />);
    await type('Puzzle');
    fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [new File(['heic'], 'circuit.heic', { type: 'image/heic' })] },
    });
    const remove = screen.getByRole('button', { name: 'detail.comments.removeScreenshot circuit.heic' });
    fireEvent.error(remove.querySelector('img')!);
    expect(screen.getByText('circuit.heic')).toBeTruthy();
    const submit = screen.getByRole('button', { name: 'detail.comments.submit' });
    fireEvent.click(submit);
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(submit);
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
    const ids = api.submit.mock.calls.map(call => call[3]?.clientRequestId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
});

it('recovers an expired snapshot once and covers its replacement before display', async () => {
    const marker = point();
    const old = { ...comment(marker.id), attachments: [{ id: 'answer', sourceSizeBytes: 5, spoiler: false }] };
    const updated = { ...old, snapshotId: 'replacement', content: 'New solution', attachments: [{ id: 'answer', sourceSizeBytes: 5, spoiler: true }] };
    api.list.mockResolvedValue([old]);
    api.context.mockResolvedValue({ targetId: old.id, path: [updated], replies: [], repliesTruncated: false });
    render(<Comments point={marker} pointName="Crate" />);
    const image = await screen.findByRole('img', { name: 'detail.comments.screenshot' });
    fireEvent.error(image);
    fireEvent.error(image);
    const reveal = await screen.findByRole('button', { name: 'detail.comments.revealScreenshot' });
    expect(screen.getByText('New solution')).toBeTruthy();
    expect(reveal.getAttribute('aria-expanded')).toBe('false');
    expect(reveal.querySelector('img')?.getAttribute('aria-hidden')).toBe('true');
    fireEvent.click(reveal);
    const covered = reveal.querySelector('img')!;
    expect(covered.getAttribute('src')).toContain('/snapshots/replacement/attachments/answer');
    expect(api.context).toHaveBeenCalledExactlyOnceWith(marker.id, old.id);
    fireEvent.error(covered);
    fireEvent.error(covered);
    expect(api.context).toHaveBeenCalledTimes(2);
});

it('restores the editable draft and original comment when an edit fails without changing another comment', async () => {
    const marker = point(), own = comment(marker.id, true); api.list.mockResolvedValue([own]); api.edit.mockRejectedValue(new Error('offline'));
    render(<Comments point={marker} pointName="Crate" />); await screen.findByText('Original comment'); fireEvent.click(await screen.findByRole('button', { name: 'detail.comments.edit' }));
    const editor = await screen.findByRole('textbox'); await waitFor(() => expect(editor.textContent).toBe('Original comment'));
    // Replace the controlled source through the real editor selection.
    act(() => { editor.focus(); }); const selection = window.getSelection(); const range = document.createRange(); range.selectNodeContents(editor); selection?.removeAllRanges(); selection?.addRange(range); fireEvent(document, new Event('selectionchange'));
    await act(async () => {
        fireEvent.paste(editor, { clipboardData: { getData: () => 'Edited comment' } });
        // Lexical has committed the visible text while React still has its previous value.
        await Promise.resolve();
        expect(editor.textContent).toBe('Edited comment');
        fireEvent.click(screen.getByRole('button', { name: 'detail.comments.submitEdit' }));
    });
    await waitFor(() => expect(api.edit).toHaveBeenCalledExactlyOnceWith(own.id, 'Edited comment', own.snapshotId));
    await waitFor(() => expect(screen.getByText('detail.comments.editFailed')).toBeTruthy());
    expect(document.querySelector(`[data-comment-id="${own.id}"]`)?.textContent).toContain('Original comment');
    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe('Edited comment'));
});

it('rolls back a failed vote and collapses a quick on/off sequence without an unnecessary request', async () => {
    const marker = point(); api.list.mockResolvedValue([comment(marker.id)]); render(<Comments point={marker} pointName="Crate" />); await screen.findByText('Original comment');
    vi.useFakeTimers(); const vote = screen.getByRole('button', { name: 'detail.comments.upvote' }); fireEvent.click(vote); expect(vote.getAttribute('aria-pressed')).toBe('true');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); }); expect(api.vote).toHaveBeenCalledExactlyOnceWith(`comment-${marker.id}`, 1); expect(vote.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(vote); fireEvent.click(vote); await act(async () => { await vi.advanceTimersByTimeAsync(300); }); expect(api.vote).toHaveBeenCalledTimes(1);
});

it('cancels an unsent vote on account changes and does not expose the previous account pending submission', async () => {
    const marker = point(), original = comment(marker.id), pending = deferred<UGCCommentSubmission>(); api.list.mockResolvedValue([original]); api.submit.mockReturnValue(pending.promise);
    render(<Comments point={marker} pointName="Crate" />); await screen.findByText('Original comment'); await type('Private pending A');
    fireEvent.click(screen.getByRole('button', { name: 'detail.comments.submit' }));
    vi.useFakeTimers(); const publicComment = document.querySelector(`[data-comment-id="${original.id}"]`)!;
    fireEvent.focusIn(publicComment.querySelector('article')!);
    const vote = screen.getAllByRole('button', { name: 'detail.comments.upvote' }).find((button) => !(button as HTMLButtonElement).disabled)!;
    expect(popover.isOpen(vote.closest('[role="toolbar"]')!)).toBe(true);
    fireEvent.click(vote);
    act(() => { useAuthStore.getState().setSessionUser({ uid: 'b', nickname: 'B' }); }); await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Private pending A')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); }); expect(api.vote).not.toHaveBeenCalled();
    await act(async () => { pending.resolve({ id: 'private-result', markerId: marker.id, parentId: null, depth: 0, status: 'pending_audit', snapshotId: 's' }); await pending.promise; });
    expect(screen.queryByText('Private pending A')).toBeNull();
    // Account switches discard the previous private overlay; returning must read it from the server.
    act(() => { useAuthStore.getState().setSessionUser({ uid: 'a', nickname: 'A' }); }); await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Private pending A')).toBeNull();
});

it('preserves a same-account draft when session metadata refreshes', async () => {
    const marker = point();
    render(<Comments point={marker} pointName="Crate" />);
    await type('Keep this draft');

    act(() => {
        useAuthStore.getState().updateSessionUser({ uid: 'a', nickname: 'Updated name' });
    });

    await waitFor(() => expect(screen.getByRole('textbox').textContent).toBe('Keep this draft'));
});

it.each(['relogin', 'account-roundtrip'])('releases drafts and queued votes across a batched %s even when the final uid matches', async (transition) => {
    const marker = point(); api.list.mockResolvedValue([comment(marker.id)]);
    render(<Comments point={marker} pointName="Crate" />); await screen.findByText('Original comment'); await type('Old session draft');
    vi.useFakeTimers(); fireEvent.click(screen.getByRole('button', { name: 'detail.comments.upvote' }));
    act(() => {
        const state = useAuthStore.getState();
        if (transition === 'relogin') state.clearSessionUser(); else state.setSessionUser({ uid: 'b', nickname: 'B' });
        state.setSessionUser({ uid: 'a', nickname: 'A' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.getByRole('textbox').textContent).toBe(''); expect(api.vote).not.toHaveBeenCalled();
});

it('keeps spoiler flags on the correct files after a paste, removal and rejected batch', async () => {
    vi.stubGlobal('URL', class extends URL {
        static override createObjectURL() { return 'blob:local'; }
        static override revokeObjectURL() {}
    });
    const { container } = render(<Comments point={point()} pointName="Crate" />);
    const editor = await type('Screenshots');
    const files = ['one', 'two', 'three'].map(name => new File(['image'], name + '.png', { type: 'image/png' }));
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.multiple).toBe(true);
    fireEvent.change(input, { target: { files: files.slice(0, 2) } });
    fireEvent.click(screen.getAllByRole('checkbox')[1]);
    fireEvent.paste(editor, { clipboardData: { files: [files[2]] } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'detail.comments.removeScreenshot one.png' }));
    fireEvent.change(input, { target: { files: Array(9).fill(files[0]) } });
    expect(await screen.findByText('feedback.attachmentCount')).toBeTruthy();
    expect(screen.getAllByRole<HTMLInputElement>('checkbox').map(box => box.checked)).toEqual([true, false]);
    api.submit.mockRejectedValueOnce(new UGCClientError('Offline', 'uploadNetwork'));
    fireEvent.click(screen.getByRole('button', { name: 'detail.comments.submit' }));
    await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
    expect(api.submit.mock.calls[0][3]?.attachments).toMatchObject([
        { file: files[1], spoiler: true }, { file: files[2], spoiler: false },
    ]);
});

it('collapses a single subtree and expands its ancestors for a linked reply', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const marker = point();
    const root = { ...comment(marker.id), author: { nickname: 'Lin', publicUid: 'owner', role: 'a' as const } };
    const child = {
        ...root, id: 'child', parentId: root.id, content: 'First reply',
        author: { nickname: 'Kai', publicUid: 'visitor', role: 'p' as const },
    };
    const leaf = { ...root, id: 'leaf', parentId: child.id, content: 'Nested reply' };
    const sibling = { ...child, id: 'sibling', content: 'Sibling' };
    api.list.mockResolvedValue([{ ...root, replies: [{ ...child, replies: [leaf] }, sibling] }]);
    render(<Comments point={marker} pointName="Crate" />);
    await screen.findByText('Nested reply');
    fireEvent.click(screen.getAllByRole('button', { name: 'common.collapse' })[1]);
    expect(screen.queryByText('Nested reply')).toBeNull();
    expect(screen.getByText('Sibling')).toBeTruthy();
    const nested = within(screen.getByRole('button', { name: 'common.expand' }));
    expect(nested.getByText('Lin')).toBeTruthy();
    expect(nested.getByText('detail.comments.op')).toBeTruthy();
    expect(nested.getByText('detail.comments.admin')).toBeTruthy();
    expect(nested.getByText('· 1 reply')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'common.collapse' }));
    expect(screen.queryByText('Sibling')).toBeNull();
    const folded = screen.getByRole('button', { name: 'common.expand' });
    expect(folded.getAttribute('aria-expanded')).toBe('false');
    expect(within(folded).getByText('Kai')).toBeTruthy();
    expect(within(folded).getByText('detail.comments.pioneer')).toBeTruthy();
    expect(within(folded).queryByText('detail.comments.op')).toBeNull();
    expect(within(folded).getByText('and others · 3 replies')).toBeTruthy();
    act(() => useMarkerStore.getState().openMarkerComment(marker.id, leaf.id));
    await waitFor(() => expect(screen.getByText('Nested reply').closest('[data-comment-id]')?.getAttribute('data-highlighted')).toBe('true'));
});
