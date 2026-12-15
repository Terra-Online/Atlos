import { act } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installPopover, setRect } from '../../../../../test-support/browser';
import { CanvasClusterPopover } from './canvasClusterPopover';

vi.mock('@/locale/fontLoader', () => ({ registerFontRegion: () => ({ update() {}, stop() {} }) }));

const anchor = { x: 80, y: 100, width: 40, height: 40 };
let host: HTMLDivElement;
let preview: CanvasClusterPopover;
let native: ReturnType<typeof installPopover>;
beforeEach(() => {
    vi.useFakeTimers();
    native = installPopover();
    host = document.createElement('div');
    document.body.append(host);
    preview = new CanvasClusterPopover(host, () => preview.hide());
});
afterEach(async () => {
    await act(async () => { preview.dispose(); await Promise.resolve(); });
    host.remove();
    native.restore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it('lets the shared popover close and can reuse it for a different marker mid-fade', async () => {
    act(() => preview.show('3 total, 2 left', anchor));
    const tooltip = host.querySelector('[role="tooltip"]')!;
    expect(native.isOpen(tooltip)).toBe(true);
    act(() => preview.hide());
    expect(native.isOpen(tooltip)).toBe(true);
    expect(tooltip.hasAttribute('inert')).toBe(true);
    expect(tooltip.textContent).toBe('3 total, 2 left');
    await act(() => vi.advanceTimersByTime(60));
    act(() => preview.show('6 total, 1 left', { ...anchor, x: 320 }));
    expect(host.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(host.querySelector('[role="tooltip"]')).toBe(tooltip);
    expect(tooltip.textContent).toBe('6 total, 1 left');
    expect(tooltip.hasAttribute('inert')).toBe(false);
    await act(() => vi.advanceTimersByTime(240));
    expect(native.isOpen(tooltip)).toBe(true);

    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(tooltip.hasAttribute('inert')).toBe(true);
    expect(native.isOpen(tooltip)).toBe(true);
    await act(() => vi.runAllTimers());
    expect(host.querySelector('[role="tooltip"]')).toBeNull();
});

it('prefers the left with a four-pixel gap and flips only when the left side is too narrow', async () => {
    act(() => preview.show('3 total, 2 left', { ...anchor, x: 320 }));
    const tooltip = host.querySelector<HTMLElement>('[role="tooltip"]')!;
    const marker = host.querySelector('[aria-hidden="true"]')!;
    setRect(marker, 320, 100, 40, 40);
    setRect(tooltip, 0, 0, 100, 28);
    act(() => { window.dispatchEvent(new Event('resize')); });
    await act(() => vi.advanceTimersToNextFrame());
    expect(tooltip.style.left).toBe('216px');

    setRect(marker, 16, 100, 36, 40);
    act(() => { window.dispatchEvent(new Event('resize')); });
    await act(() => vi.advanceTimersToNextFrame());
    expect(tooltip.style.left).toBe('56px');
    expect(host.querySelector('[role="tooltip"]')).toBe(tooltip);
});

it('does not keep a closing tooltip around with reduced motion', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    act(() => preview.show('3 total, 2 left', anchor));
    const tooltip = host.querySelector('[role="tooltip"]')!;
    expect(native.isOpen(tooltip)).toBe(true);
    act(() => preview.hide());
    expect(host.querySelector('[role="tooltip"]')).toBeNull();
});
