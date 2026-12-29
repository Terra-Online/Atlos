import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useMinimap } from './use-minimap';

afterEach(() => {
    cleanup();
    localStorage.removeItem('world-minimap');
    vi.unstubAllGlobals();
});

it('reveals the map for every point jump without persisting the override', () => {
    localStorage.setItem('world-minimap', 'off');
    const { result, rerender } = renderHook(
        (visible) => useMinimap(true, visible),
        { initialProps: true },
    );
    expect(result.current.shown).toBe(true);
    rerender(false);
    expect(result.current.shown).toBe(false);
    expect(result.current.enabled).toBe(true);
    rerender(true);
    expect(result.current.shown).toBe(true);
    expect(localStorage.getItem('world-minimap')).toBe('off');
    act(() => result.current.change(false));
    expect(result.current.shown).toBe(false);
    act(() => result.current.setReveal(true));
    expect(result.current.shown).toBe(true);
    act(() => result.current.setReveal(false));
    expect(result.current.shown).toBe(false);
    expect(localStorage.getItem('world-minimap')).toBe('off');
});

it('keeps the touch default until an explicit choice is made', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const { result, unmount } = renderHook(() => useMinimap(false, true));
    expect(result.current.shown).toBe(false);
    expect(localStorage.getItem('world-minimap')).toBeNull();
    act(() => result.current.change(true));
    unmount();
    const next = renderHook(() => useMinimap(false, true));
    expect(next.result.current.shown).toBe(true);
});
