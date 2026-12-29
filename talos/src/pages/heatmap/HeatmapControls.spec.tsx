import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OEM_AUTH_DISMISS_EVENT, OEM_AUTH_OPEN_EVENT } from '@/component/shared/account/authEvents';
import { setCachedBinding } from '@/services/cache/backend';
import { getHeatmapPreference } from '@/services/endfield';
import { useAuthStore } from '@/store/auth';
import { useLocatorStore } from '@/store/locator';
import HeatmapControls from './HeatmapControls';

vi.mock('@/locale', () => ({ useTranslateUI: () => (key: string) => key, useLocale: () => 'en-US' }));
vi.mock('@/services/endfield', async (original) => ({
    ...await original<typeof import('@/services/endfield')>(),
    getHeatmapPreference: vi.fn(),
    getEFBindingStatus: vi.fn(() => Promise.resolve({ binding: { bound: false, enabled: false } })),
}));

const auth = useAuthStore.getState();
const locator = useLocatorStore.getState();
afterEach(() => {
    cleanup();
    useAuthStore.setState(auth, true);
    useLocatorStore.setState(locator, true);
    localStorage.clear();
    vi.clearAllMocks();
});

function login(uid: string) {
    useAuthStore.setState({ sessionUser: { uid, nickname: uid }, sessionVersion: auth.sessionVersion + 1 });
}

function show() {
    const props = { visible: true, onToggle: vi.fn(), heatmap: { period: 'current', setPeriod: vi.fn(), rasters: [] } } as const;
    const view = render(<HeatmapControls {...props} enabled={false} />);
    const trigger = screen.getByRole('button', { name: 'heatmap.title' });
    fireEvent.pointerOver(trigger, { pointerType: 'mouse' });
    const join = screen.getByRole<HTMLButtonElement>('button', { name: 'heatmap.joinContribution' });
    return { props, view, trigger, join };
}

it('opens on hover while off and enables viewing when a range is selected', () => {
    const { props, view, trigger } = show();
    expect(trigger.hasAttribute('title')).toBe(false);
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(screen.getByRole('radio', { name: 'heatmap.current', checked: true })).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText(/heatmap\.(title|hide|error)|common.reload/)).toBeNull();
    const about = screen.getByRole('link', { name: 'heatmap.about' });
    expect(about.getAttribute('href')).toBe('https://blog.opendfieldmap.org/en/docs/privacy#community-heatmap');
    expect(about.getAttribute('target')).toBe('_blank');
    expect(about.getAttribute('rel')).toBe('noopener noreferrer');
    fireEvent.click(screen.getByRole('radio', { name: 'heatmap.120d' }));
    expect(props.heatmap.setPeriod).toHaveBeenCalledWith('120d');
    expect(props.onToggle).toHaveBeenCalledExactlyOnceWith(true);
    fireEvent.pointerOut(trigger, { pointerType: 'mouse' });
    expect(screen.queryByRole('region')).toBeNull();
    const panel = view.container.querySelector('[data-heatmap-panel]');
    expect(panel?.getAttribute('data-state')).toBe('exiting');
    expect(panel?.hasAttribute('inert')).toBe(true);
});

it('toggles viewing on each trigger click', () => {
    const { props, view, trigger } = show();
    fireEvent.click(trigger);
    view.rerender(<HeatmapControls {...props} enabled />);
    fireEvent.click(trigger);
    expect(props.onToggle.mock.calls).toEqual([[true], [false]]);
});

it.each([true, false])('resumes binding after login unless dismissed (dismissed=%s)', async (dismissed) => {
    const open = vi.fn();
    window.addEventListener(OEM_AUTH_OPEN_EVENT, open, { once: true });
    fireEvent.click(show().join);
    expect(open).toHaveBeenCalledOnce();
    expect(screen.queryByRole('region')).toBeNull();
    if (dismissed) window.dispatchEvent(new Event(OEM_AUTH_DISMISS_EVENT));
    await act(() => { login('unbound'); return Promise.resolve(); });
    expect(useLocatorStore.getState().bindReq).toBe(dismissed ? 0 : 1);
});

it.each([true, false])('routes bound users by confirmed contribution status (enabled=%s)', async (enabled) => {
    const uid = 'bound-' + enabled;
    login(uid);
    setCachedBinding(uid, { bound: true, enabled: true });
    vi.mocked(getHeatmapPreference).mockResolvedValue({ enabled, revision: 1, noticeVersion: 'v1' });
    const { join } = show();
    await waitFor(() => expect(getHeatmapPreference).toHaveBeenCalledOnce());
    await waitFor(() => expect(join.disabled).toBe(enabled));
    fireEvent.click(join);
    expect(useLocatorStore.getState().configReq).toBe(enabled ? 0 : 1);
    expect(useLocatorStore.getState().bindReq).toBe(0);
});
