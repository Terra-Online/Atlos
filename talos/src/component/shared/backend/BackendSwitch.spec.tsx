import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../../test-support/browser';
import { BackendSwitch } from './BackendSwitch';

const runtime = vi.hoisted(() => ({ isProductionReadOnly: false, canSwitchBackend: true, switchBackend: vi.fn() }));
vi.mock('@/services/http/backendEnvironment', () => runtime);
vi.mock('@/locale', async () => (await import('../testFixtures')).localeFixture);
vi.mock('@/locale/useFontRegion', async () => {
    const { fontRef } = await import('../testFixtures');
    return { useFontRegion: () => fontRef };
});
vi.mock('@/platform/pictureInPicture', async () => (await import('../testFixtures')).pipFixture);
vi.mock('@/platform/theme', () => ({ initTheme: vi.fn() }));

beforeEach(() => {
    installResizeObserver();
    runtime.isProductionReadOnly = false;
    runtime.switchBackend.mockReset();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('requires confirmation, cancels without switching and reports unavailable storage without reloading', () => {
    render(<BackendSwitch surface="map" />);
    const trigger = screen.getByRole('button', { name: /Beta.*UAT/ });
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog').textContent).toContain('匿名查看公开数据');
    expect(screen.getByRole('dialog').textContent).toContain('本地进度分开保存');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(runtime.switchBackend).not.toHaveBeenCalled();
    fireEvent.click(trigger);
    runtime.switchBackend.mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: '切换到 PROD 只读' }));
    expect(runtime.switchBackend).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert').textContent).toContain('存储');
});

it('provides a keyboard-dismissible return path on a production user hub without presenting a login form', () => {
    runtime.isProductionReadOnly = true;
    render(<BackendSwitch surface="hub" />);
    expect(screen.getByRole('link', { name: '查看公开地图' }).getAttribute('href')).toBe('/');
    fireEvent.click(screen.getByRole('button', { name: '返回 UAT' }));
    expect(screen.getByRole('dialog').textContent).toContain('返回 UAT');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { hidden: true }).closest('[inert]')).not.toBeNull();
    expect(runtime.switchBackend).not.toHaveBeenCalled();
});
