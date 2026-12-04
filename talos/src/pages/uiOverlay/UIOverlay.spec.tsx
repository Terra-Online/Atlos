import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import UIOverlay from './UIOverlay';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { useAuthStore } from '@/store/auth';
import type { NotificationUnreadCounts } from '@/services/notifications/client';
import { installResizeObserver } from '../../../test-support/browser';
type PanelProps = { open: boolean; onClose: () => void; onUnreadChange?: (counts: NotificationUnreadCounts) => void };
const state = vi.hoisted(() => ({ mobile: false, pip: false, suppress: false, unread: false, checked: true, account: vi.fn(), initTheme: vi.fn(), cleanupTheme: vi.fn(), toggleTheme: vi.fn(), t: (key: string) => key,
    modulePending: undefined as Promise<void> | undefined, updateUnread: null as ((counts: NotificationUnreadCounts) => void) | null }));
vi.mock('@/locale', () => ({ useTranslateUI: () => state.t, useLocale: () => 'en-US' }));
vi.mock('@/locale/fontLoader', () => ({ registerFontRegion: () => ({ update: () => {}, stop: () => {} }) }));
vi.mock('@/platform/device', async (original) => ({
    ...await original<typeof import('@/platform/device')>(),
    useDevice: () => ({ isMobile: state.mobile }),
}));
vi.mock('@/platform/pictureInPicture', () => ({ useAppPictureInPicture: () => ({ active: state.pip }), useAppDocument: () => document }));
vi.mock('@/platform/theme', () => ({ initTheme: state.initTheme, cleanupTheme: state.cleanupTheme, toggleTheme: state.toggleTheme }));
vi.mock('@/component/shared/account/authEvents', () => ({ openOemAccountModal: state.account }));
vi.mock('@/services/routing', () => ({ shouldSuppressInitialAutoOverlays: () => state.suppress }));
vi.mock('./useAnnFlow', async () => {
    const { useState } = await import('react');
    return { useAnnouncementFlow: () => { const [unread, setUnread] = useState(state.unread); return { announcements: [], hasUnreadAnnouncement: unread, setHasUnreadAnnouncement: setUnread, announcementChecked: state.checked }; } };
});
vi.mock('@/component/shared/language/language', () => ({ default: ({ open, onClose }: PanelProps) => open ? <section role="dialog" aria-label="Language"><button onClick={onClose}>Close language</button></section> : null }));
vi.mock('@/pages/notify/notify', () => ({ default: ({ open, onClose, onUnreadChange }: PanelProps) => { state.updateUnread = onUnreadChange ?? null; return open ? <section role="dialog" aria-label="Notifications"><button onClick={onClose}>Close notifications</button></section> : null; } }));
vi.mock('@/pages/settings/settings', () => ({ default: ({ open, onClose }: PanelProps) => open ? <section role="dialog" aria-label="Settings"><button onClick={onClose}>Close settings</button></section> : null }));
vi.mock('@/pages/announcement/announcement', async () => {
    await state.modulePending;
    return { default: ({ open, onClose }: PanelProps) => open ? <section role="dialog" aria-label="Announcements"><button onClick={onClose}>Close announcements</button></section> : null };
});
vi.mock('@/pages/regSwitch/regSwitch', () => ({ RegionContainer: () => <div data-testid="region-control" /> }));
vi.mock('@/component/layerSwitch/layerSwitch', () => ({ LayerSwitch: () => null }));
vi.mock('@/pages/locator', () => ({ LocatorButton: ({ variant }: { variant: string }) => <div data-testid={`locator-${variant}`} /> }));
vi.mock('@/pages/detail/detail', () => ({ Detail: ({ suspended }: { suspended?: boolean }) => (
    <div data-testid="desktop-detail" aria-hidden={suspended || undefined} inert={suspended || undefined} />
) }));
vi.mock('@/pages/filterList/filterList.desktop', () => ({ default: () => <div data-testid="desktop-filter-list" /> }));
vi.mock('@/pages/scopeIndicator/ScopeIndicator', () => ({ default: () => null }));
vi.mock('@/pages/scale/scale', () => ({ default: () => null }));
const prefs = useUiPrefsStore.getState(), auth = useAuthStore.getState();
beforeEach(() => { vi.clearAllMocks(); installResizeObserver(); state.mobile = false; state.pip = false; state.suppress = false; state.unread = false; state.checked = true; state.modulePending = undefined; state.updateUnread = null; useUiPrefsStore.setState({ isUserGuideOpen: false, announcementFlowReady: false }); useAuthStore.setState({ sessionUser: null }); });
afterEach(() => { cleanup(); useUiPrefsStore.setState(prefs, true); useAuthStore.setState(auth, true); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const click = async (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); await Promise.resolve(); });

it('opens panels through real headbar controls, clears them on UI hide and keeps the visibility control available', async () => {
    const toggle = vi.fn(); const view = render(<UIOverlay isSidebarOpen onToggleUI={toggle} />);
    await click('headbar.language'); expect(screen.getByRole('dialog', { name: 'Language' })).toBeTruthy();
    await click('headbar.settings'); expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
    view.rerender(<UIOverlay isSidebarOpen visible={false} onToggleUI={toggle} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    const hide = screen.getByRole('button', { name: /headbar.hideUI/ }); fireEvent.click(hide); expect(toggle).toHaveBeenCalledOnce();
    expect(screen.getByTestId('desktop-detail').closest('[inert]')).toBeTruthy();
    view.rerender(<UIOverlay isSidebarOpen visible={false} showVisibilityControl={false} />);
    expect(screen.queryByRole('button', { name: /headbar.hideUI/ })).toBeNull();
});

it('opens the announcement only after the list and the dialog module are ready', async () => {
    let release!: () => void;
    state.modulePending = new Promise<void>((resolve) => { release = resolve; });
    state.checked = false;
    const view = render(<UIOverlay isSidebarOpen={false} userGuideReady />);
    await click('headbar.announcement');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'headbar.announcement' }).disabled).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useUiPrefsStore.getState().isAnnouncementOpen).toBe(false);

    await act(async () => { release(); await vi.dynamicImportSettled(); });
    expect(screen.queryByRole('dialog')).toBeNull();
    state.checked = true;
    view.rerender(<UIOverlay isSidebarOpen={false} userGuideReady />);
    expect(screen.getByRole('dialog', { name: 'Announcements' })).toBeTruthy();
    expect(useUiPrefsStore.getState().isAnnouncementOpen).toBe(true);
});

it('waits for detailed guide readiness before automatically opening an unread announcement once', async () => {
    state.unread = true; useUiPrefsStore.setState({ isUserGuideOpen: true });
    const view = render(<UIOverlay isSidebarOpen={false} userGuideReady={false} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(<UIOverlay isSidebarOpen={false} userGuideReady />); expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { useUiPrefsStore.getState().setIsUserGuideOpen(false); await Promise.resolve(); });
    expect(screen.getByRole('dialog', { name: 'Announcements' })).toBeTruthy();
    expect(useUiPrefsStore.getState().isAnnouncementOpen).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close announcements' }));
    expect(useUiPrefsStore.getState()).toMatchObject({ isAnnouncementOpen: false, announcementFlowReady: true });
    view.rerender(<UIOverlay isSidebarOpen={false} userGuideReady />); expect(screen.queryByRole('dialog')).toBeNull();
});

it('suppresses initial auto panels on shared links while retaining explicit announcement intent and PiP restrictions', async () => {
    state.suppress = true; state.unread = true; const view = render(<UIOverlay isSidebarOpen={false} userGuideReady />);
    expect(screen.queryByRole('dialog')).toBeNull(); expect(useUiPrefsStore.getState().announcementFlowReady).toBe(true);
    await click('headbar.announcement'); expect(screen.getByRole('dialog', { name: 'Announcements' })).toBeTruthy();
    state.pip = true; view.rerender(<UIOverlay isSidebarOpen={false} userGuideReady />);
    for (const name of ['headbar.auth', 'headbar.help', 'headbar.announcement']) expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true);
});


it('renders a mobile locator without duplicating the desktop detail and filter strip', () => {
    state.mobile = true; render(<UIOverlay isSidebarOpen />);
    expect(screen.getByTestId('locator-mobile')).toBeTruthy(); expect(screen.queryByTestId('locator-desktop')).toBeNull();
    expect(screen.queryByTestId('desktop-detail')).toBeNull(); expect(screen.queryByTestId('desktop-filter-list')).toBeNull();
});

it.each([true, false])('offers one floating point detail in compact Layers (mobile breakpoint=%s)', (mobile) => {
    state.mobile = mobile;
    useUiPrefsStore.setState({ mobileDrawerSnapIndex: 2 });
    const view = render(<UIOverlay isSidebarOpen={false} />);
    if (mobile) expect(screen.getByTestId('region-control').closest('[data-snap="2"]')).toBeTruthy();
    view.rerender(<UIOverlay isSidebarOpen compactLayers mapLegend={<div>Layers modes</div>} />);
    expect(screen.getByTestId('region-control').closest('[data-snap]')).toBeNull();
    const hud = screen.getByText('Layers modes').closest('[data-layer-mobile-hud]');
    const detail = screen.getByTestId('desktop-detail');
    expect(hud?.contains(detail)).toBe(true);
    expect(screen.getByTestId('locator-mobile')).toBeTruthy();
    expect(screen.queryByTestId('locator-desktop')).toBeNull();
    expect(screen.queryByTestId('desktop-filter-list')).toBeNull();
    view.rerender(<UIOverlay isSidebarOpen compactLayers layerOverview mapLegend={<div>Layers modes</div>} />);
    expect(screen.getByTestId('desktop-detail')).toBe(detail);
    expect(detail.getAttribute('aria-hidden')).toBe('true');
    expect(detail.hasAttribute('inert')).toBe(true);
    expect(hud?.contains(screen.getByText('Layers modes'))).toBe(true);
    view.rerender(<UIOverlay isSidebarOpen compactLayers mapLegend={<div>Layers modes</div>} />);
    expect(screen.getByTestId('desktop-detail')).toBe(detail);
    expect(detail.hasAttribute('inert')).toBe(false);
});

it('reflects notification unread changes in the headbar while the panel is closed', () => {
    const view = render(<UIOverlay isSidebarOpen={false} />);
    act(() => { state.updateUnread!({ system: 1, community: 0, total: 1 }); });
    expect(view.container.querySelector('[data-badge="notify"]')).toBeTruthy();
    act(() => { state.updateUnread!({ system: 0, community: 0, total: 0 }); });
    expect(view.container.querySelector('[data-badge="notify"]')).toBeNull();
    view.unmount(); expect(state.cleanupTheme).toHaveBeenCalledOnce();
});
