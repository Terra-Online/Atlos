import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { world } from './locale/data/ui/en-US.json';
import { world as german } from './locale/data/ui/de-DE.json';
import { CameraShortcuts } from './camera-shortcuts';

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

it('tracks simultaneous flight keys, dual modifiers and loss of focus', () => {
    render(
        <CameraShortcuts
            surface={document.createElement('canvas')}
            labels={world.camera}
        />,
    );
    const space = screen.getByRole('img', { name: 'Space' });
    const shift = screen.getByText('Shift');
    const w = screen.getByText('W');
    expect(space.dataset.ch).toBe('2u');
    for (const code of ['KeyW', 'Space', 'ShiftLeft', 'ShiftRight']) {
        fireEvent.keyDown(window, { code });
    }
    expect(w.hasAttribute('data-pressed')).toBe(true);
    expect(space.hasAttribute('data-pressed')).toBe(true);
    fireEvent.keyUp(window, { code: 'Space' });
    fireEvent.keyUp(window, { code: 'ShiftLeft' });
    expect(space.hasAttribute('data-pressed')).toBe(false);
    expect(shift.hasAttribute('data-pressed')).toBe(true);
    fireEvent.keyUp(window, { code: 'ShiftRight' });
    expect(shift.hasAttribute('data-pressed')).toBe(false);
    expect(w.hasAttribute('data-pressed')).toBe(true);
    fireEvent.blur(window);
    expect(w.hasAttribute('data-pressed')).toBe(false);
    fireEvent.keyDown(window, { code: 'Unidentified', key: ' ' });
    fireEvent.keyDown(window, { code: 'Shift', key: 'Shift', location: 2 });
    expect(space.hasAttribute('data-pressed')).toBe(true);
    expect(shift.hasAttribute('data-pressed')).toBe(true);
    fireEvent.keyUp(window, { key: ' ' });
    fireEvent.keyUp(window, { code: 'ShiftRight' });
    expect(space.hasAttribute('data-pressed')).toBe(false);
    expect(shift.hasAttribute('data-pressed')).toBe(false);
});

it('lights only the viewport mouse action and expires wheel feedback', () => {
    vi.useFakeTimers();
    const canvas = document.createElement('canvas');
    const { container } = render(
        <CameraShortcuts surface={canvas} labels={world.camera} />,
    );
    const active = () =>
        Array.from(
            container.querySelectorAll('[data-pressed]'),
            (key) => key.textContent || key.getAttribute('data-type'),
        );
    fireEvent.mouseDown(document.body, { button: 2 });
    expect(active()).toEqual([]);
    fireEvent.mouseDown(canvas, { button: 2 });
    expect(active()).toEqual(['right-click']);
    fireEvent.mouseUp(window, { button: 2 });
    fireEvent.wheel(canvas, { deltaY: 1 });
    expect(active()).toEqual(['wheel']);
    fireEvent.wheel(canvas, { deltaY: -1, ctrlKey: true });
    expect(active()).toEqual(['Ctrl', 'wheel']);
    act(() => {
        vi.runAllTimers();
    });
    expect(active()).toEqual([]);
});

it('uses physical movement codes even when the keyboard differs from the UI language', async () => {
    const layout = new Map([
        ['KeyW', 'z'],
        ['KeyA', 'q'],
    ]);
    const keyboard = Object.assign(new EventTarget(), {
        getLayoutMap: () => Promise.resolve(layout),
    });
    const previous = Object.getOwnPropertyDescriptor(navigator, 'keyboard');
    Object.defineProperty(navigator, 'keyboard', {
        configurable: true,
        value: keyboard,
    });
    try {
        render(
            <CameraShortcuts
                surface={document.createElement('canvas')}
                labels={german.camera}
            />,
        );
        const z = await screen.findByText('Z');
        expect(screen.getByText('Strg')).toBeTruthy();
        expect(screen.getByText('Q')).toBeTruthy();
        fireEvent.keyDown(window, { code: 'KeyW', key: 'z' });
        expect(z.hasAttribute('data-pressed')).toBe(true);
        fireEvent.keyUp(window, { code: 'KeyW', key: 'z' });
        expect(z.hasAttribute('data-pressed')).toBe(false);
        layout.set('KeyW', 'w');
        layout.set('KeyA', 'a');
        act(() => {
            keyboard.dispatchEvent(new Event('layoutchange'));
        });
        expect(await screen.findByText('W')).toBeTruthy();
    } finally {
        if (previous) Object.defineProperty(navigator, 'keyboard', previous);
        else Reflect.deleteProperty(navigator, 'keyboard');
    }
});
