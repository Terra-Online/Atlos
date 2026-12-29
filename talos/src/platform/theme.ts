export type Theme = 'light' | 'dark';
export type ThemeMode = 'light' | 'dark' | 'auto';
export const THEME_URL_PARAM = 'theme';

export const parseThemeMode = (value: string | null | undefined): ThemeMode | null => {
    const normalized = value?.trim().toLowerCase();
    return normalized === 'light' || normalized === 'dark' || normalized === 'auto' ? normalized : null;
};

export const getUrlThemePreference = (search?: string): ThemeMode | null => {
    const rawSearch = search ?? (typeof window !== 'undefined' ? window.location.search : '');
    if (!rawSearch) return null;
    return parseThemeMode(new URLSearchParams(rawSearch).get(THEME_URL_PARAM));
};

interface ThemeSwitch {
    target: Theme;
    startMix: number;
    startedAt: number;
    durationMs: number;
    easing: string;
    reversingShorteningFactor: number;
    id: number;
}

interface ThemeManager {
    invertRef: { current: boolean };
    switchingRef: { current: boolean };
    unsubRef: { current: (() => void) | null };
    faviconUnsubRef: { current: (() => void) | null };
}

const manager: ThemeManager = {
    invertRef: { current: false },
    switchingRef: { current: false },
    unsubRef: { current: null },
    faviconUnsubRef: { current: null },
};

let activeSwitch: Readonly<ThemeSwitch> | null = null;
let activeCssTransition: CSSTransition | undefined;
let switchTimer: ReturnType<typeof setTimeout> | undefined;
let stopWatchingMotion: (() => void) | undefined;
let nextSwitchId = 0;

export const getActiveThemeSwitch = () => activeSwitch;

function clearThemeSwitch() {
    clearTimeout(switchTimer);
    switchTimer = undefined;
    stopWatchingMotion?.();
    stopWatchingMotion = undefined;
    activeSwitch = null;
    activeCssTransition = undefined;
    manager.switchingRef.current = false;
    document.documentElement.removeAttribute('data-theme-switching');
}

function themeDuration(value: string) {
    if (value === '0') return 0;
    const time = /^(\d*\.?\d+)(ms|s)$/i.exec(value);
    return time ? Number(time[1]) * (time[2].toLowerCase() === 's' ? 1000 : 1) : 350;
}

function startCssTransitions(startedAt: number, calculatedDuration: number, reversing: boolean) {
    if (typeof CSSTransition === 'undefined') return;
    const previousTransition = reversing ? activeCssTransition : undefined;
    const previousEffect = previousTransition?.effect;
    // Resolve style changes immediately. Pending CSS transitions can otherwise
    // start on the next frame when the theme was changed between frames.
    let sameTransition: CSSTransition | undefined;
    let scopeTransition: CSSTransition | undefined;
    let matchingDuration: CSSTransition | undefined;
    for (const animation of document.getAnimations()) {
        if (!(animation instanceof CSSTransition) || animation.startTime !== null) continue;
        const effect = animation.effect;
        if (!(effect instanceof KeyframeEffect)) continue;
        const target = effect.target;
        if (!target?.closest('.theme-transition-scope')) continue;
        animation.startTime = startedAt;

        const duration = effect.getTiming().duration;
        if (!target.isConnected || typeof duration !== 'number') continue;
        const difference = Math.abs(duration - calculatedDuration);
        if (reversing) {
            // A newly mounted element's full duration can be close to the calculated reversal.
            if (difference <= 2 && previousEffect instanceof KeyframeEffect &&
                target === previousEffect.target && effect.pseudoElement === previousEffect.pseudoElement &&
                animation.transitionProperty === previousTransition?.transitionProperty) {
                sameTransition ??= animation;
            }
        } else if (effect.pseudoElement === null && target.classList.contains('theme-transition-scope')) {
            scopeTransition ??= animation;
        } else if (difference <= 1) {
            matchingDuration ??= animation;
        }
    }
    return reversing ? sameTransition : scopeTransition ?? matchingDuration;
}

export function createThemeTiming(duration: number, easing: string): {
    sample(elapsed: number): number;
    dispose?(): void;
} {
    if (typeof KeyframeEffect === 'undefined' || typeof Animation === 'undefined') {
        return { sample: (elapsed) => elapsed / duration };
    }
    // A targetless effect uses the browser's CSS easing without running a second clock.
    const effect = new KeyframeEffect(null, [], { duration, easing, fill: 'both' });
    const animation = new Animation(effect, null);
    return {
        sample(elapsed) {
            animation.currentTime = elapsed;
            return effect.getComputedTiming().progress ?? elapsed / duration;
        },
        dispose: () => animation.cancel(),
    };
}

// Get stored theme preference from uiPrefs localStorage
const getStoredThemePreference = (): ThemeMode => {
    try {
        const stored = localStorage.getItem('ui-prefs');
        if (stored) {
            const parsed: unknown = JSON.parse(stored);
            if (parsed && typeof parsed === 'object' && 'state' in parsed) {
                const state = (parsed as { state?: unknown }).state;
                if (state && typeof state === 'object' && 'theme' in state) {
                    const theme = (state as { theme?: unknown }).theme;
                    if (theme === 'light' || theme === 'dark' || theme === 'auto') {
                        return theme;
                    }
                }
            }
        }
    } catch {
        // ignore parse errors
    }
    return 'auto';
};

const updateFavicons = (mode: Theme) => {
    const selectors = ['link[rel="icon"]', 'link[rel="apple-touch-icon"]'];
    
    selectors.forEach(sel => {
        document.querySelectorAll(sel).forEach((el) => {
            const link = el as HTMLLinkElement;
            const originalHref = link.getAttribute('href');
            if (!originalHref) return;

            // Remove _dark if present to get base name (e.g., favicon_dark.svg -> favicon.svg)
            let newHref = originalHref.replace(/_dark(\.[a-z0-9]+)$/i, '$1');
            
            if (mode === 'dark') {
                // Add _dark suffix (e.g., favicon.svg -> favicon_dark.svg)
                newHref = newHref.replace(/(\.[a-z0-9]+)$/i, '_dark$1');
            }
            
            // Only update if changed to avoid flickering
            if (newHref !== link.getAttribute('href')) {
                link.href = newHref;
            }
        });
    });
};

// Favicons should ALWAYS follow browser/system preference (prefers-color-scheme),
// independent from in-app theme switching (data-theme).
export const startFaviconSystemFollow = () => {
    manager.faviconUnsubRef.current?.();
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = (isDark: boolean) => updateFavicons(isDark ? 'dark' : 'light');

    // Apply once immediately
    apply(mql.matches);

    const listener = (e: MediaQueryListEvent) => {
        apply(e.matches);
    };

    if (mql.addEventListener) {
        mql.addEventListener('change', listener);
        manager.faviconUnsubRef.current = () => mql.removeEventListener('change', listener);
    } else if ('onchange' in mql) {
        mql.onchange = listener;
        manager.faviconUnsubRef.current = () => {
            mql.onchange = null;
        };
    }
};

const updateThemeColor = (mode: Theme) => {
    if (document.documentElement.dataset.safariMap === 'browser') {
        // Let Safari sample the map at the notch instead of pinning the theme's solid tint.
        document.querySelectorAll('meta[name="theme-color"]').forEach(meta => meta.remove());
        return;
    }
    const fallbackColor = mode === 'dark' ? '#111111' : '#f2f2eb';
    const mapBackground = getComputedStyle(document.documentElement)
        .getPropertyValue('--map-bg')
        .trim();
    const color = mapBackground || fallbackColor;

    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
        meta.setAttribute('content', color);
    });
};

export const applyTheme = (mode: Theme, withTransition = true) => {
    const root = document.documentElement;
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const animate = withTransition && !motion?.matches;
    const style = animate ? getComputedStyle(root) : null;
    const baseDurationMs = style ? themeDuration(style.getPropertyValue('--theme-transition-duration').trim()) : 0;
    if (baseDurationMs > 0 && mode === root.dataset.theme) return;
    const easing = style?.getPropertyValue('--theme-transition-ease').trim() || 'ease';
    const now = performance.now();
    const timelineTime = document.timeline?.currentTime;
    const startedAt = typeof timelineTime === 'number' ? timelineTime : now;
    const previous = activeSwitch;
    const reversing = baseDurationMs > 0 && previous !== null && mode !== previous.target &&
        startedAt < previous.startedAt + previous.durationMs;
    let startMix = mode === 'dark' ? 0 : 1;
    let reversingShorteningFactor = 1;
    if (reversing) {
        const effect = activeCssTransition?.effect;
        let progress = effect && effect instanceof KeyframeEffect && effect.target?.isConnected
            ? effect.getComputedTiming().progress : null;
        if (progress == null) {
            const timing = createThemeTiming(previous.durationMs, previous.easing);
            progress = timing.sample(Math.max(0, startedAt - previous.startedAt));
            timing.dispose?.();
        }
        const previousTarget = previous.target === 'dark' ? 1 : 0;
        startMix = previous.startMix + (previousTarget - previous.startMix) * progress;
        // CSS Transitions §3.1 includes the distance carried over from an earlier reversal.
        const previousFactor = previous.reversingShorteningFactor;
        reversingShorteningFactor = Math.min(1, Math.abs(progress * previousFactor + (1 - previousFactor)));
    }
    const calculatedDuration = baseDurationMs * reversingShorteningFactor;
    if (calculatedDuration > 0) {
        // Keep the CSS scope and base duration in place so the browser shortens its own transition.
        clearTimeout(switchTimer);
        stopWatchingMotion?.();
        const id = ++nextSwitchId;
        manager.switchingRef.current = true;
        root.setAttribute('data-theme-switching', '');
        root.setAttribute('data-theme', mode);
        activeCssTransition = startCssTransitions(startedAt, calculatedDuration, reversing);
        // Use the browser's effective duration when it rounds the reversal to
        // its internal timeline precision.
        const cssDuration = activeCssTransition?.effect?.getTiming().duration;
        const durationMs = typeof cssDuration === 'number' ? cssDuration : calculatedDuration;
        activeSwitch = { target: mode, startMix, startedAt, durationMs, easing, reversingShorteningFactor, id };
        const finish = () => { if (activeSwitch?.id === id) clearThemeSwitch(); };
        const onMotionChange = (event: MediaQueryListEvent) => { if (event.matches) finish(); };
        motion?.addEventListener?.('change', onMotionChange);
        stopWatchingMotion = () => motion?.removeEventListener?.('change', onMotionChange);
        switchTimer = setTimeout(finish, Math.ceil(Math.max(0, durationMs + (startedAt - now))));
    } else {
        clearThemeSwitch();
        root.setAttribute('data-theme', mode);
    }
    updateThemeColor(mode);
};

export const getSystemTheme = (): Theme =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

export const startSystemFollow = (immediate = true, withTransition = false) => {
    manager.unsubRef.current?.();
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        if (immediate) applyTheme(manager.invertRef.current ? 'dark' : 'light', withTransition);
        return;
    }
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
        const sys = mql.matches ? 'dark' : 'light';
        const theme = manager.invertRef.current ? (sys === 'dark' ? 'light' : 'dark') : sys;
        applyTheme(theme, withTransition);
    };
    const listener = (e: MediaQueryListEvent) => {
        manager.invertRef.current = false; // reset invert on system change
        applyTheme(e.matches ? 'dark' : 'light', true);
    };
    if (immediate) apply();
    if (mql.addEventListener) {
        mql.addEventListener('change', listener);
        manager.unsubRef.current = () => mql.removeEventListener('change', listener);
    } else if ('onchange' in mql) {
        mql.onchange = listener;
        manager.unsubRef.current = () => { mql.onchange = null; };
    }
};

export const toggleTheme = () => {
    if (manager.switchingRef.current) return; // debounce: prevent interrupting animation
    // Toggle between light and dark, update store preference
    const current = document.documentElement.getAttribute('data-theme') as Theme;
    const next: Theme = current === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    // Update uiPrefs store (will be persisted)
    try {
        const stored = localStorage.getItem('ui-prefs');
        if (stored) {
            const parsed: unknown = JSON.parse(stored);
            if (parsed && typeof parsed === 'object' && 'state' in parsed) {
                const state = (parsed as { state?: unknown }).state;
                if (state && typeof state === 'object') {
                    (state as { theme: ThemeMode }).theme = next;
                    localStorage.setItem('ui-prefs', JSON.stringify(parsed));
                }
            }
        }
    } catch {
        // ignore
    }
};

export const initTheme = () => {
    // Always keep favicons synced to browser/system preference.
    // This is intentionally independent from in-app theme mode.
    startFaviconSystemFollow();

    const preference = getUrlThemePreference() ?? getStoredThemePreference();
    if (preference === 'light' || preference === 'dark') {
        manager.unsubRef.current?.();
        manager.unsubRef.current = null;
        // Apply explicit preference directly without touching localStorage.
        applyTheme(preference, false);
    } else {
        // Auto mode: follow system
        startSystemFollow();
    }
};

export const cleanupTheme = () => {
    manager.unsubRef.current?.();
    manager.unsubRef.current = null;
    manager.faviconUnsubRef.current?.();
    manager.faviconUnsubRef.current = null;
    clearThemeSwitch();
};
