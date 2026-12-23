import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useTheme } from './useTheme';
import { applyTheme, cleanupTheme, getActiveThemeSwitch, initTheme, startSystemFollow, toggleTheme } from './theme';

(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const html = document.documentElement;

afterEach(() => {
    cleanupTheme();
    html.style.removeProperty('--theme-transition-duration');
    html.style.removeProperty('--theme-transition-ease');
    window.history.replaceState(null, '', '/');
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

function mockMedia({ dark = false, reduce = false } = {}) {
    const preference = (matches: boolean) => Object.assign(new EventTarget(), { matches });
    const system = preference(dark);
    const motion = preference(reduce);
    vi.stubGlobal('matchMedia', (query: string) => query === '(prefers-color-scheme: dark)' ? system : motion);
    const change = (media: typeof system, matches: boolean) => {
        media.matches = matches;
        media.dispatchEvent(Object.assign(new Event('change'), { matches }));
    };
    return { setSystem: (matches: boolean) => change(system, matches), setMotion: (matches: boolean) => change(motion, matches) };
}

it('reflects actual theme through transition debounce and external changes', async () => {
    const node = document.createElement('div');
    const root = createRoot(node);
    const Label = () => createElement('span', null, useTheme());
    try {
        applyTheme('light', false);
        await act(async () => { root.render(createElement(Label)); await Promise.resolve(); });
        expect(node.textContent).toBe('light');
        await act(async () => {
            toggleTheme();
            toggleTheme();
            await Promise.resolve();
        });
        expect(node.textContent).toBe('dark');
        await act(async () => {
            applyTheme('light', false);
            await Promise.resolve();
        });
        expect(node.textContent).toBe('light');
    } finally {
        await act(async () => { root.unmount(); await Promise.resolve(); });
    }
});

it.each(['350ms', '.35s'])('uses %s and the CSS easing, preserving the clock for a repeated target', (duration) => {
    vi.useFakeTimers();
    applyTheme('light', false);
    html.style.setProperty('--theme-transition-duration', duration);
    html.style.setProperty('--theme-transition-ease', 'ease-in-out');
    applyTheme('dark');
    const active = getActiveThemeSwitch();
    expect(active).toMatchObject({ target: 'dark', durationMs: 350, easing: 'ease-in-out' });
    expect(html.hasAttribute('data-theme-switching')).toBe(true);
    vi.advanceTimersByTime(349);
    applyTheme('dark');
    expect(getActiveThemeSwitch()).toBe(active);
    vi.advanceTimersByTime(1);
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);
});

it.each(['0ms', '0'])('applies duration %s immediately and leaves manual toggles available', (duration) => {
    html.style.setProperty('--theme-transition-duration', duration);
    applyTheme('light', false);
    toggleTheme();
    expect(html.dataset.theme).toBe('dark');
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);
    toggleTheme();
    expect(html.dataset.theme).toBe('light');
});

it('clears an in-flight switch when reduced motion becomes active and applies further changes immediately', () => {
    const { setMotion } = mockMedia();
    applyTheme('light', false);
    applyTheme('dark');
    expect(getActiveThemeSwitch()?.target).toBe('dark');
    setMotion(true);
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);
    toggleTheme();
    expect(html.dataset.theme).toBe('light');
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);
});

it('starts Auto instantly at startup and animates when Settings starts following the system', () => {
    vi.useFakeTimers();
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValueOnce('{"state":{"theme":"auto"}}');
    mockMedia({ dark: true });
    applyTheme('light', false);
    initTheme();
    expect(html.dataset.theme).toBe('dark');
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);

    applyTheme('light', false);
    startSystemFollow(true, true);
    expect(html.dataset.theme).toBe('dark');
    expect(getActiveThemeSwitch()).toMatchObject({ target: 'dark', startMix: 0, durationMs: 350 });
    vi.advanceTimersByTime(350);
    expect(getActiveThemeSwitch()).toBeNull();
});

it('uses eased progress and the CSS shortening factor through repeated OS and settings reversals', () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    const { setSystem } = mockMedia({ dark: true });
    html.style.setProperty('--theme-transition-duration', '400ms');
    html.style.setProperty('--theme-transition-ease', 'ease-in');
    // Model a nonlinear Web Animations effect so linear elapsed time would fail this test.
    vi.stubGlobal('KeyframeEffect', class {
        time = 0;
        constructor(_target: unknown, _keyframes: unknown, private options: { duration: number; easing: string }) {
            expect(options.easing).toBe('ease-in');
        }
        getComputedTiming() { return { progress: (this.time / this.options.duration) ** 2 }; }
    });
    vi.stubGlobal('Animation', class {
        constructor(private effect: { time: number }) {}
        set currentTime(time: number) { this.effect.time = time; }
        cancel() {}
    });
    startSystemFollow();
    setSystem(false);
    const os = getActiveThemeSwitch();
    expect(os?.target).toBe('light');
    vi.advanceTimersByTime(200);
    applyTheme('dark');
    const settings = getActiveThemeSwitch();
    expect(settings).toMatchObject({ target: 'dark', startMix: .75, startedAt: 200,
        durationMs: 100, reversingShorteningFactor: .25 });
    expect(settings?.id).not.toBe(os?.id);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(50);
    applyTheme('light');
    const reversedAgain = getActiveThemeSwitch();
    expect(reversedAgain).toMatchObject({ target: 'light', startMix: .8125, startedAt: 250,
        durationMs: 325, reversingShorteningFactor: .8125 });
    expect(html.style.getPropertyValue('--theme-transition-duration')).toBe('400ms');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(324);
    expect(getActiveThemeSwitch()).toBe(reversedAgain);
    expect(html.hasAttribute('data-theme-switching')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);
});

it.each([
    { elapsed: 150, progress: 78 / 350, reversedDuration: 79.5, durationMs: 79.5 },
    { elapsed: 349, progress: 349.5 / 350, reversedDuration: undefined, durationMs: 349.5 },
])('uses a $durationMs ms reversal clock when a newly mounted element transitions first', (scenario) => {
    const { elapsed, progress, reversedDuration, durationMs } = scenario;
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    html.style.setProperty('--theme-transition-duration', '350ms');
    const scope = document.createElement('div');
    scope.className = 'theme-transition-scope';
    const existing = scope.appendChild(document.createElement('span'));
    document.body.appendChild(scope);

    class Effect {
        readonly pseudoElement = null;
        constructor(readonly target: Element, private duration: number) {}
        getTiming() { return { duration: this.duration }; }
        getComputedTiming() { return { progress }; }
    }
    class Transition {
        readonly transitionProperty = 'color';
        startTime: number | null = null;
        constructor(readonly effect: Effect) {}
    }
    vi.stubGlobal('KeyframeEffect', Effect);
    vi.stubGlobal('CSSTransition', Transition);
    const initial = new Transition(new Effect(existing, 350));
    const getAnimations = vi.fn().mockReturnValueOnce([initial]);
    Object.defineProperty(document, 'getAnimations', { configurable: true, value: getAnimations });

    try {
        applyTheme('light', false);
        applyTheme('dark');
        vi.advanceTimersByTime(elapsed);
        const mounted = document.createElement('span');
        scope.prepend(mounted);
        const pending = [new Transition(new Effect(mounted, 350))];
        if (reversedDuration !== undefined) pending.push(new Transition(new Effect(existing, reversedDuration)));
        getAnimations.mockReturnValueOnce(pending);

        applyTheme('light');

        expect(getActiveThemeSwitch()).toMatchObject({ target: 'light', startedAt: elapsed, durationMs });
        for (const transition of pending) {
            expect(transition.startTime).toBe(elapsed);
        }
    } finally {
        Reflect.deleteProperty(document, 'getAnimations');
        scope.remove();
    }
});

it('clears the active switch on an instant same-target apply and on cleanup', () => {
    vi.useFakeTimers();
    applyTheme('light', false);
    applyTheme('dark');
    expect(getActiveThemeSwitch()?.target).toBe('dark');
    applyTheme('dark', false);
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    applyTheme('light');
    expect(getActiveThemeSwitch()?.target).toBe('light');
    cleanupTheme();
    expect(getActiveThemeSwitch()).toBeNull();
    expect(html.hasAttribute('data-theme-switching')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
});

it('applies ?theme= overrides without modifying localStorage and falls back on invalid values', () => {
    const { setSystem } = mockMedia({ dark: true });
    const lightStored = '{"state":{"theme":"light"}}';
    localStorage.setItem('ui-prefs', lightStored);

    window.history.replaceState(null, '', '/satellite/?theme=dark');
    initTheme();
    expect(html.dataset.theme).toBe('dark');
    setSystem(false);
    expect(html.dataset.theme).toBe('dark');
    expect(localStorage.getItem('ui-prefs')).toBe(lightStored);

    const darkStored = '{"state":{"theme":"dark"}}';
    localStorage.setItem('ui-prefs', darkStored);
    window.history.replaceState(null, '', '/?theme=LIGHT');
    initTheme();
    expect(html.dataset.theme).toBe('light');
    expect(localStorage.getItem('ui-prefs')).toBe(darkStored);

    localStorage.setItem('ui-prefs', lightStored);
    setSystem(true);
    window.history.replaceState(null, '', '/?theme=auto');
    initTheme();
    expect(html.dataset.theme).toBe('dark');
    expect(localStorage.getItem('ui-prefs')).toBe(lightStored);

    window.history.replaceState(null, '', '/?theme=invalid');
    initTheme();
    expect(html.dataset.theme).toBe('light');
    expect(localStorage.getItem('ui-prefs')).toBe(lightStored);
});
