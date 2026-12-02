import { createThemeTiming, type getActiveThemeSwitch } from '../../../../../src/platform/theme.ts';

type ThemeSwitch = NonNullable<ReturnType<typeof getActiveThemeSwitch>>;
type Timing = ReturnType<typeof createThemeTiming>;

export function createThemeBlend(timing = createThemeTiming) {
    let settledSwitchId: number | undefined;
    let active: { id: number; timing: Timing } | undefined;

    function dispose() {
        active?.timing.dispose?.();
        active = undefined;
    }

    return {
        get animating() { return active !== undefined; },
        update(dark: boolean, transition: ThemeSwitch | null, time: number, reducedMotion: boolean) {
            const to = dark ? 1 : 0;
            const matches = transition?.target === (dark ? 'dark' : 'light');
            if (!matches || time >= transition.startedAt + transition.durationMs ||
                reducedMotion || settledSwitchId === transition.id) {
                if (matches) settledSwitchId = transition.id;
                dispose();
                return to;
            }
            if (active?.id !== transition.id) {
                dispose();
                active = { id: transition.id, timing: timing(transition.durationMs, transition.easing) };
            }
            const progress = active.timing.sample(Math.max(0, time - transition.startedAt));
            return transition.startMix + (to - transition.startMix) * progress;
        },
        dispose,
    };
}
