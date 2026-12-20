import { useCallback, useEffect, useRef, useState } from 'react';
import type { Viewer } from '@endfield/noclip-viewer/host';
import styles from './camera-bar.module.scss';

const DEAD_ZONE = 0.2;
const RADIUS = 44;

/** Game-style analog stick. The base follows the touch origin and fades after release. */
export function VirtualJoystick({
    controls,
    label = 'Move',
}: {
    controls: Pick<Viewer['controls'], 'setTouchMove'>;
    label?: string;
}) {
    const pointer = useRef<number | null>(null);
    const origin = useRef({ x: 0, y: 0 });
    const [position, setPosition] = useState({ x: 0, y: 0 });
    const [knob, setKnob] = useState({ x: 0, y: 0 });
    const [active, setActive] = useState(false);

    const release = useCallback(() => {
        if (pointer.current === null) return;
        pointer.current = null;
        controls.setTouchMove([0, 0]);
        setKnob({ x: 0, y: 0 });
        setActive(false);
    }, [controls]);
    useEffect(() => {
        window.addEventListener('blur', release);
        document.addEventListener('visibilitychange', release);
        return () => {
            window.removeEventListener('blur', release);
            document.removeEventListener('visibilitychange', release);
            release();
        };
    }, [release]);

    const update = (clientX: number, clientY: number) => {
        const dx = clientX - origin.current.x;
        const dy = clientY - origin.current.y;
        const distance = Math.hypot(dx, dy);
        const scale = distance > RADIUS ? RADIUS / distance : 1;
        const x = dx * scale;
        const y = dy * scale;
        setKnob({ x, y });
        const normalized = Math.min(1, distance / RADIUS);
        if (normalized <= DEAD_ZONE) {
            controls.setTouchMove([0, 0]);
            return;
        }
        const strength = (normalized - DEAD_ZONE) / (1 - DEAD_ZONE);
        controls.setTouchMove([
            (dx / distance) * strength,
            (-dy / distance) * strength,
        ]);
    };

    return (
        <div
            className={styles.joystickSurface}
            onPointerDown={(event) => {
                if (event.pointerType !== 'touch' || pointer.current !== null)
                    return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                pointer.current = event.pointerId;
                const bounds = event.currentTarget.getBoundingClientRect();
                origin.current = { x: event.clientX, y: event.clientY };
                setPosition({
                    x: event.clientX - bounds.left,
                    y: event.clientY - bounds.top,
                });
                setActive(true);
                update(event.clientX, event.clientY);
            }}
            onPointerMove={(event) => {
                if (
                    event.pointerId !== pointer.current ||
                    !event.currentTarget.hasPointerCapture(event.pointerId)
                )
                    return;
                event.preventDefault();
                update(event.clientX, event.clientY);
            }}
            onPointerUp={(event) => {
                if (event.pointerId !== pointer.current) return;
                event.preventDefault();
                release();
            }}
            onPointerCancel={(event) => {
                if (event.pointerId === pointer.current) release();
            }}
            onLostPointerCapture={(event) => {
                if (event.pointerId === pointer.current) release();
            }}
        >
            <div
                className={`${styles.joystick} ${active ? styles.joystickActive : ''}`}
                role='application'
                aria-label={label}
                style={{ left: position.x, top: position.y }}
            >
                {Math.hypot(knob.x, knob.y) > RADIUS * DEAD_ZONE && (
                    <svg
                        aria-hidden='true'
                        className={styles.joystickArrow}
                        viewBox='0 0 352 352'
                        style={{
                            transform: `rotate(${Math.atan2(knob.x, -knob.y)}rad)`,
                        }}
                    >
                        <path d='M92 36Q118 18 153 14Q163 13 174 4Q176 2 178 4Q189 13 199 14Q234 18 260 36L257 43Q176 -4 95 43Z' />
                    </svg>
                )}
                <svg
                    aria-hidden='true'
                    className={styles.joystickKnob}
                    viewBox='0 0 144 144'
                    style={{ transform: `translate(${knob.x}px, ${knob.y}px)` }}
                >
                    <path d='M60 60h6v6h-6z M69 60h6v6h-6z M78 60h6v6h-6z M60 69h6v6h-6z M69 69h6v6h-6z M78 69h6v6h-6z M60 78h6v6h-6z M69 78h6v6h-6z M78 78h6v6h-6z' />
                </svg>
            </div>
        </div>
    );
}
