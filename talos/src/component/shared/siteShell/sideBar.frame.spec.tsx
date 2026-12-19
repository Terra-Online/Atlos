import { createRef } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SideBarFrame, { SidebarFooter } from './sideBar.frame';
import styles from './sideBar.module.scss';
import { getSidebarMaxWidth, useUiPrefsStore } from '@/store/uiPrefs';
import { translate as t } from '../testFixtures';
import { installPointerCapture, installResizeObserver } from '../../../../test-support/browser';
import { COMMENT_EMOJI_IDS, commentEmojiToken } from '@/component/shared/comments/emojiData';
import type * as BackendEnvironment from '@/services/http/backendEnvironment';

const device = vi.hoisted(() => ({ isMobile: false, width: 1280, height: 800 }));
const mode = vi.hoisted(() => ({ readOnly: false }));
vi.mock('@/services/http/backendEnvironment', async (original) => ({
    ...await original<typeof BackendEnvironment>(),
    get isProductionReadOnly() { return mode.readOnly; },
}));
vi.mock('@/platform/device', async (original) => ({ ...await original<typeof import('@/platform/device')>(), useDevice: () => device, useAppViewport: () => device }));
vi.mock('@/locale', async () => (await import('../testFixtures')).localeFixture);
vi.mock('@/locale/useFontRegion', async () => {
    const { fontRef } = await import('../testFixtures');
    return { useFontRegion: () => fontRef };
});
vi.mock('@/platform/pictureInPicture', async () => (await import('../testFixtures')).pipFixture);
vi.mock('@/component/shared/account/idcard', () => ({ default: () => <div data-testid="account">Account</div> }));
let restorePointer: () => void;
beforeEach(() => {
    mode.readOnly = false;
    device.isMobile = false;
    device.height = 800;
    installResizeObserver();
    restorePointer = installPointerCapture();
    useUiPrefsStore.setState({ sidebarOpen: true, sidebarWidth: 400, mobileDrawerSnapIndex: 0 });
});
afterEach(() => { cleanup(); restorePointer(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('omits the account session host and feedback action while keeping support available in read-only mode', async () => {
    mode.readOnly = true;
    render(<SideBarFrame><p>Filters</p></SideBarFrame>);
    await act(async () => {});
    expect(screen.queryByTestId('account')).toBeNull();
    expect(screen.queryByRole('button', { name: t('feedback.title') })).toBeNull();
    expect(screen.getByRole('button', { name: t('support.title') })).toBeTruthy();
});

it('forwards content and bottom tools, persists desktop toggles, and makes a hidden sidebar inert', async () => {
    const content = createRef<HTMLDivElement>();
    const toggle = vi.fn();
    const props = { contentRef: content, onToggle: toggle, bottomTools: <button>Bottom tool</button> };
    const view = render(<SideBarFrame {...props}><p>Filters</p></SideBarFrame>);
    await act(async () => {});
    expect(content.current?.textContent).toContain('Filters');
    expect(screen.getByTestId('account')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Bottom tool' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('common.collapse') }));
    expect(useUiPrefsStore.getState().sidebarOpen).toBe(false);
    expect(toggle).toHaveBeenCalledWith(false);
    view.rerender(<SideBarFrame {...props} visible={false}><p>Filters</p></SideBarFrame>);
    const frame = view.container.querySelector('[data-sidebar-layout="desktop"]')!;
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(frame.getAttribute('aria-hidden')).toBe('true');
});

it('previews resizing without persisting each move, then commits a clamped width on release', async () => {
    const view = render(<div className="app"><SideBarFrame><p>Filters</p></SideBarFrame></div>);
    await act(async () => {});
    const app = view.container.firstElementChild as HTMLElement;
    const handle = view.container.querySelector<HTMLElement>(`.${styles.resizeHandle}`)!;
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 400 });
    expect(handle.hasPointerCapture(1)).toBe(true);
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 450 });
    expect(app.style.getPropertyValue('--sidebar-width')).toBe('450px');
    expect(useUiPrefsStore.getState().sidebarWidth).toBe(400);
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 10000 });
    expect(handle.hasPointerCapture(1)).toBe(false);
    expect(useUiPrefsStore.getState().sidebarWidth).toBe(getSidebarMaxWidth(device.width));
});

it.each(['pointercancel', 'lostpointercapture', 'unmount'] as const)('rolls back the resize preview and releases ownership on %s', async (reason) => {
    const app = document.createElement('div');
    app.className = 'app';
    app.style.setProperty('--sidebar-width', '400px');
    document.body.append(app);
    const view = render(<SideBarFrame><p>Filters</p></SideBarFrame>, { container: app });
    try {
        await act(async () => {});
        const handle = view.container.querySelector<HTMLElement>(`.${styles.resizeHandle}`)!;
        fireEvent.pointerDown(handle, { pointerId: 1, clientX: 400 });
        fireEvent.pointerMove(handle, { pointerId: 1, clientX: 450 });
        expect(handle.classList.contains(styles.dragging)).toBe(true);
        expect(app.style.getPropertyValue('--sidebar-width')).toBe('450px');
        if (reason === 'unmount') view.unmount();
        else fireEvent(handle, new PointerEvent(reason, { bubbles: true, pointerId: 1 }));
        expect(app.style.getPropertyValue('--sidebar-width')).toBe('400px');
        expect(useUiPrefsStore.getState().sidebarWidth).toBe(400);
        expect(handle.hasPointerCapture(1)).toBe(false);
        if (reason !== 'unmount') {
            expect(handle.classList.contains(styles.dragging)).toBe(false);
            fireEvent.pointerMove(handle, { pointerId: 1, clientX: 550 });
            expect(app.style.getPropertyValue('--sidebar-width')).toBe('400px');
            // The cancelled interaction must not stop a subsequent resize.
            fireEvent.pointerDown(handle, { pointerId: 2, clientX: 400 });
            fireEvent.pointerUp(handle, { pointerId: 2, clientX: 420 });
            expect(useUiPrefsStore.getState().sidebarWidth).toBe(420);
        }
    } finally { view.unmount(); app.remove(); }
});

it('locks app sidebars open at their requested width without exposing desktop toggle/resize controls', async () => {
    const view = render(<SideBarFrame lockedOpen fixedWidth={320}><p>Archives</p></SideBarFrame>);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: t('common.collapse') })).toBeNull();
    expect(view.container.querySelector(`.${styles.resizeHandle}`)).toBeNull();
    expect((view.container.firstElementChild as HTMLElement).style.getPropertyValue('--sidebar-width')).toBe('320px');
});

it('drives the real mobile drawer from stored snap commands and updates the stored snap after a handle cycle', async () => {
    device.isMobile = true;
    useUiPrefsStore.setState({ mobileDrawerSnapIndex: 2 });
    const toggle = vi.fn();
    render(<SideBarFrame onToggle={toggle}><p>Archives</p></SideBarFrame>);
    await act(async () => {});
    const drawer = document.querySelector<HTMLElement>('[data-font-region="drawer"]')!;
    await waitFor(() => expect(drawer.style.getPropertyValue('--drawer-size')).toBe('680px'));
    fireEvent.click(screen.getByRole('button', { name: 'Drawer drag handle' }));
    await waitFor(() => expect(drawer.style.getPropertyValue('--drawer-size')).toBe('64px'));
    expect(useUiPrefsStore.getState().mobileDrawerSnapIndex).toBe(0);
    expect(toggle).toHaveBeenLastCalledWith(false);
});

it('opens and closes the real support dialog from the shared footer and exposes safe social links', async () => {
    render(<SidebarFooter />);
    fireEvent.click(screen.getByRole('button', { name: t('support.title') }));
    expect(screen.getByRole('dialog', { name: t('support.title') })).toBeTruthy();
    for (const name of ['GitHub', 'Discord', 'Bluesky', 'X/Twitter', 'QQ']) {
        const link = screen.getByRole<HTMLAnchorElement>('link', { name });
        expect(link.target).toBe('_blank');
        expect(link.rel).toContain('noopener');
    }
    fireEvent.click(screen.getByRole('button', { name: t('common.close') }));
    expect(screen.getByRole('dialog').parentElement?.hasAttribute('inert')).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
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

it('keeps a formatted suggestion and its submission ID through a failed send and retry', async () => {
    const send = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockResolvedValueOnce(Response.json({ threadId: '1462378579403735252' }));
    vi.stubGlobal('fetch', send);
    render(<SidebarFooter />);
    fireEvent.click(screen.getByRole('button', { name: t('feedback.title') }));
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
    await screen.findByText(t('feedback.sent'));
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
    render(<SidebarFooter />);
    fireEvent.click(screen.getByRole('button', { name: t('feedback.title') }));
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
