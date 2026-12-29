import { memo, useEffect, useState } from 'react';
import { flightKey } from '@endfield/noclip-viewer/controls';
import { Shortcut, type KeyChip } from '@/component/shortcut';
import styles from './camera-bar.module.scss';

export type CameraLabels =
    typeof import('./locale/data/ui/en-US.json').world.camera;

const movement = ['KeyW', 'KeyA', 'KeyS', 'KeyD'];
const displayed = new Set([
    ...movement,
    'Space',
    'ShiftLeft',
    'ShiftRight',
    'Tab',
    'ControlLeft',
    'ControlRight',
    'Escape',
    'Mouse0',
    'Mouse2',
]);

// Layout maps are optional. In their absence the four physical flight keys
// can still tell us their printed characters when pressed without modifiers.
interface Keyboard extends EventTarget {
    getLayoutMap?(): Promise<Pick<ReadonlyMap<string, string>, 'get'>>;
}

function legend(value: string | undefined) {
    const text = value?.toUpperCase();
    return text && [...text].length === 1 && text.trim() ? text : undefined;
}

function useInputs(surface: HTMLElement) {
    const [letters, setLetters] = useState<Record<string, string>>({});
    const [pressed, setPressed] = useState<ReadonlySet<string>>(
        () => new Set(),
    );
    const [pulse, setPulse] = useState('');
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        const held = new Set<string>();
        let locked = document.pointerLockElement === surface;
        let timer: number | undefined;
        const keyboard = (navigator as Navigator & { keyboard?: Keyboard })
            .keyboard;
        let revision = 0;
        const readLayout = async () => {
            if (!keyboard?.getLayoutMap) return;
            const request = ++revision;
            try {
                const layout = await keyboard.getLayoutMap();
                if (signal.aborted || revision !== request) return;
                const next: Record<string, string> = {};
                for (const code of movement) {
                    const letter = legend(layout.get(code));
                    if (letter) next[code] = letter;
                }
                setLetters(next);
            } catch {
                // A permissions policy may block layout queries.
            }
        };
        const refresh = () => void readLayout();
        refresh();
        keyboard?.addEventListener?.('layoutchange', refresh, { signal });
        window.addEventListener('focus', refresh, { signal });

        const flash = (code: string) => {
            window.clearTimeout(timer);
            setPulse(code);
            timer = window.setTimeout(() => setPulse(''), 160);
        };
        const update = (code: string, down: boolean) => {
            if (!displayed.has(code) || held.has(code) === down) return;
            if (down) held.add(code);
            else held.delete(code);
            setPressed(new Set(held));
        };
        const reset = () => {
            window.clearTimeout(timer);
            setPulse('');
            if (!held.size) return;
            held.clear();
            setPressed(new Set());
        };
        const keyDown = (event: KeyboardEvent) => {
            if (event.repeat || event.metaKey || event.isComposing) return;
            if (
                event.target instanceof HTMLElement &&
                (event.target.isContentEditable ||
                    event.target.matches('input,textarea,select'))
            )
                return;
            const code = flightKey(event);
            if (
                movement.includes(code) &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.shiftKey
            ) {
                const letter = legend(event.key);
                if (letter)
                    setLetters((current) =>
                        current[code] === letter
                            ? current
                            : { ...current, [code]: letter },
                    );
            }
            update(code, true);
        };
        window.addEventListener('keydown', keyDown, { signal });
        window.addEventListener('keyup', (event) => update(flightKey(event), false), {
            signal,
            capture: true,
        });
        surface.addEventListener(
            'mousedown',
            (event) => update('Mouse' + event.button, true),
            { signal },
        );
        window.addEventListener(
            'mouseup',
            (event) => update('Mouse' + event.button, false),
            { signal, capture: true },
        );
        surface.addEventListener(
            'wheel',
            (event) => flash(event.ctrlKey ? 'CtrlWheel' : 'Wheel'),
            { signal, passive: true },
        );
        surface.addEventListener('pointercancel', reset, { signal });
        window.addEventListener('blur', reset, { signal });
        document.addEventListener('visibilitychange', reset, { signal });
        document.addEventListener(
            'pointerlockchange',
            () => {
                const wasLocked = locked;
                locked = document.pointerLockElement === surface;
                if (wasLocked && !locked) {
                    reset();
                    // The browser can consume Escape itself while releasing the pointer.
                    if (document.hasFocus()) flash('Escape');
                }
            },
            { signal },
        );
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [surface]);
    return { letters, pressed, pulse };
}

type Props = { surface: HTMLElement; labels: CameraLabels };

// Camera telemetry changes continuously. Only refresh the key caps on input or a locale switch.
export const CameraShortcuts = memo(function CameraShortcuts({
    surface,
    labels,
}: Props) {
    const { letters, pressed, pulse } = useInputs(surface);
    const control = (label: string, keys: KeyChip[]) => (
        <span className={styles.control}>
            <Shortcut keys={keys} scale={0.75} />
            <span dir='auto'>{label}</span>
        </span>
    );
    return (
        <div className={styles.controls}>
            {control(labels.look, [
                {
                    label: '',
                    ariaLabel: labels.leftClick,
                    type: 'left-click',
                    pressed: pressed.has('Mouse0'),
                },
            ])}
            {control(
                labels.move,
                movement.map((code) => ({
                    label: letters[code] ?? code.slice(3),
                    pressed: pressed.has(code),
                })),
            )}
            {control(labels.up, [
                {
                    label: '',
                    ariaLabel: labels.space,
                    type: 'space',
                    size: '2u',
                    pressed: pressed.has('Space'),
                },
            ])}
            {control(labels.down, [
                {
                    label: labels.shift,
                    size: '2u',
                    pressed:
                        pressed.has('ShiftLeft') || pressed.has('ShiftRight'),
                },
            ])}
            {control(labels.boost, [
                {
                    label: '',
                    ariaLabel: labels.rightClick,
                    type: 'right-click',
                    pressed: pressed.has('Mouse2'),
                },
            ])}
            {control(labels.slow, [
                { label: labels.tab, size: '2u', pressed: pressed.has('Tab') },
            ])}
            {control(labels.zoom, [
                {
                    label: '',
                    ariaLabel: labels.wheel,
                    type: 'wheel',
                    pressed: pulse === 'Wheel',
                },
            ])}
            {control(labels.adjustSpeed, [
                {
                    label: labels.ctrl,
                    size: '2u',
                    pressed:
                        pressed.has('ControlLeft') ||
                        pressed.has('ControlRight') ||
                        pulse === 'CtrlWheel',
                },
                {
                    label: '',
                    ariaLabel: labels.wheel,
                    type: 'wheel',
                    pressed: pulse === 'CtrlWheel',
                },
            ])}
            {control(labels.release, [
                {
                    label: labels.esc,
                    size: '2u',
                    pressed: pressed.has('Escape') || pulse === 'Escape',
                },
            ])}
        </div>
    );
});
