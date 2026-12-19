import { useEffect, useRef, useState } from 'react';
import styles from './camera-bar.module.scss';

const directions = ['KeyW', 'KeyA', 'KeyS', 'KeyD'] as const;
type Direction = (typeof directions)[number];

const keyName: Record<Direction, string> = {
    KeyW: 'w',
    KeyA: 'a',
    KeyS: 's',
    KeyD: 'd',
};

/** A persistent touch movement stick. It feeds the same controls as WASD. */
export function VirtualJoystick({ label = 'Move' }: { label?: string }) {
    const root = useRef<HTMLDivElement>(null);
    const held = useRef<Set<Direction>>(new Set());
    const [knob, setKnob] = useState({ x: 0, y: 0 });

    useEffect(() => {
        const release = () => {
            for (const code of held.current) {
                window.dispatchEvent(
                    new KeyboardEvent('keyup', {
                        bubbles: true,
                        code,
                        key: keyName[code],
                    }),
                );
            }
            held.current.clear();
            setKnob({ x: 0, y: 0 });
        };
        window.addEventListener('blur', release);
        document.addEventListener('visibilitychange', release);
        return () => {
            window.removeEventListener('blur', release);
            document.removeEventListener('visibilitychange', release);
            release();
        };
    }, []);

    const update = (clientX: number, clientY: number) => {
        const element = root.current;
        if (!element) return;
        const bounds = element.getBoundingClientRect();
        const radius = Math.min(bounds.width, bounds.height) * 0.34;
        const dx = clientX - (bounds.left + bounds.width / 2);
        const dy = clientY - (bounds.top + bounds.height / 2);
        const distance = Math.hypot(dx, dy);
        const scale = distance > radius ? radius / distance : 1;
        const x = dx * scale;
        const y = dy * scale;
        setKnob({ x, y });
        const next = new Set<Direction>();
        if (x < -radius * 0.22) next.add('KeyA');
        if (x > radius * 0.22) next.add('KeyD');
        if (y < -radius * 0.22) next.add('KeyW');
        if (y > radius * 0.22) next.add('KeyS');
        for (const code of directions) {
            const before = held.current.has(code);
            const after = next.has(code);
            if (before === after) continue;
            window.dispatchEvent(
                new KeyboardEvent(after ? 'keydown' : 'keyup', {
                    bubbles: true,
                    code,
                    key: keyName[code],
                }),
            );
        }
        held.current = next;
    };

    return (
        <div
            ref={root}
            className={styles.joystick}
            role='application'
            aria-label={label}
            onPointerDown={(event) => {
                event.preventDefault();
                root.current?.setPointerCapture(event.pointerId);
                update(event.clientX, event.clientY);
            }}
            onPointerMove={(event) => {
                if (root.current?.hasPointerCapture(event.pointerId)) {
                    event.preventDefault();
                    update(event.clientX, event.clientY);
                }
            }}
            onPointerUp={(event) => {
                event.preventDefault();
                root.current?.releasePointerCapture(event.pointerId);
                for (const code of held.current) {
                    window.dispatchEvent(
                        new KeyboardEvent('keyup', {
                            bubbles: true,
                            code,
                            key: keyName[code],
                        }),
                    );
                }
                held.current.clear();
                setKnob({ x: 0, y: 0 });
            }}
            onPointerCancel={() => {
                for (const code of held.current) {
                    window.dispatchEvent(
                        new KeyboardEvent('keyup', {
                            bubbles: true,
                            code,
                            key: keyName[code],
                        }),
                    );
                }
                held.current.clear();
                setKnob({ x: 0, y: 0 });
            }}
        >
            <span
                className={styles.joystickKnob}
                style={{
                    transform: `translate(calc(-50% + ${knob.x}px), calc(-50% + ${knob.y}px))`,
                }}
            />
        </div>
    );
}
