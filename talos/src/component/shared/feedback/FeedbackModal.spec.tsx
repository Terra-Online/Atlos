import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../../test-support/browser';
import { COMMENT_EMOJI_IDS, commentEmojiToken } from '@/component/shared/comments/emojiData';
import { translate as t } from '../testFixtures';
import FeedbackModal from './FeedbackModal';

vi.mock('@/locale', async () => (await import('../testFixtures')).localeFixture);
vi.mock('@/locale/useFontRegion', async () => {
    const { fontRef } = await import('../testFixtures');
    return { useFontRegion: () => fontRef };
});
vi.mock('@/platform/pictureInPicture', async () => (await import('../testFixtures')).pipFixture);

beforeEach(() => {
    installResizeObserver();
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const pasteFeedback = async (editor: HTMLElement, text: string) => {
    await act(() => {
        editor.focus();
        return Promise.resolve();
    });
    // jsdom focus alone does not reliably place a caret for Lexical's paste command.
    const range = document.createRange();
    range.selectNodeContents(editor.querySelector('p') ?? editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent(document, new Event('selectionchange'));
    fireEvent.paste(editor, { clipboardData: { getData: () => text } });
};

it.each(['sent', 'queued'] as const)('keeps a formatted suggestion and its ID through a failed send and retry (%s)', async (status) => {
    const send = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockResolvedValueOnce(status === 'queued'
            ? Response.json({ ticket: 'OEMFB-A001', queued: true }, { status: 202 })
            : Response.json({ threadId: '1462378579403735252' }));
    vi.stubGlobal('fetch', send);
    render(<FeedbackModal open onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: t('feedback.title') })).toBeTruthy();
    const editor = await screen.findByRole('textbox', { name: t('feedback.body') });
    const emoji = commentEmojiToken(COMMENT_EMOJI_IDS[0]);
    const body = `**Filters**\nPlease add a saved filter. ${emoji}`;
    await pasteFeedback(editor, body);
    await waitFor(() => expect(editor.querySelector('strong')?.textContent).toBe('Filters'));
    expect(editor.textContent).toContain(emoji);
    expect(editor.querySelector('img')).toBeNull();

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: t('feedback.submit') });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await screen.findByText(t('feedback.failed'));
    expect(editor.textContent).toContain('Please add a saved filter.');
    expect(send).toHaveBeenCalledTimes(1);

    fireEvent.click(submit);
    await screen.findByText(t(`feedback.${status}`));
    expect(send).toHaveBeenCalledTimes(2);
    const [url, init] = send.mock.calls[0];
    expect(url).toMatch(/\/feedback\/v1$/);
    expect(init).toMatchObject({ method: 'POST', credentials: 'include' });
    if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
    const submitted = JSON.parse(init.body) as { body: string; submissionId: string };
    expect(Object.keys(submitted).sort()).toEqual(['body', 'submissionId']);
    expect(submitted.body).toBe(body);
    expect(submitted.submissionId).toMatch(/^[a-f0-9-]{36}$/);
    expect(send.mock.calls[1][1]?.body).toBe(init?.body);
    await waitFor(() => expect(submit.disabled).toBe(true));
});

it('adds selected and pasted images to the reply slot and sends only the remaining images', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ threadId: '1462378579403735252' }));
    vi.stubGlobal('fetch', send);
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
        static override createObjectURL(file: Blob | MediaSource) {
            return file instanceof File ? `blob:${file.name}` : 'blob:preview';
        }
        static override revokeObjectURL = revoke;
    });
    render(<FeedbackModal open onClose={vi.fn()} />);
    const forumLink = screen.getByRole('link', { name: 'Discord Forum' });
    expect(forumLink.getAttribute('href')).toBe('https://discord.gg/qRGPbRXTQx');
    expect(forumLink.closest('p')?.querySelectorAll('br')).toHaveLength(2);
    const editor = await screen.findByRole('textbox', { name: t('feedback.body') });
    await pasteFeedback(editor, 'Check this map view.');
    await waitFor(() => expect(editor.textContent).toBe('Check this map view.'));
    const picker = screen.getByLabelText<HTMLInputElement>(t('feedback.attachImage'), { selector: 'input' });
    expect(picker.multiple).toBe(true);
    const select = (...files: File[]) => fireEvent.change(picker, { target: { files } });

    select(new File(['text'], 'note.txt', { type: 'text/plain' }));
    expect(screen.getByRole('alert').textContent).toBe(t('detail.errors.unsupportedType'));
    const newFile = new File(['new screenshot'], 'new.png', { type: 'image/png' });
    const pasted = new File(['clipboard screenshot'], 'pasted.png', { type: 'image/png' });
    select(new File(['old screenshot'], 'old.png', { type: 'image/png' }), newFile);
    const dialog = screen.getByRole('dialog', { name: t('feedback.title') });
    dialog.focus();
    fireEvent.paste(dialog, { clipboardData: { files: [pasted], getData: () => 'not part of the draft' } });
    const remove = screen.getByRole('button', { name: `${t('common.clear')} old.png` });
    const preview = remove.closest('[data-visible="true"]');
    expect(preview?.querySelectorAll('button')).toHaveLength(3);
    const thumbnail = remove.querySelector('img');
    expect(thumbnail?.getAttribute('src')).toBe('blob:old.png');
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(remove);
    expect(screen.queryByText('old.png')).toBeNull();
    expect(editor.textContent).toBe('Check this map view.');
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:old.png');
    expect(send).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: t('feedback.submit') }));
    await screen.findByText(t('feedback.sent'));
    const init = send.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).has('content-type')).toBe(false);
    if (!(init?.body instanceof FormData)) throw new Error('Expected a multipart form');
    expect(init.body.getAll('file')).toEqual([newFile, pasted]);
    expect(init.body.get('body')).toBe('Check this map view.');
});
