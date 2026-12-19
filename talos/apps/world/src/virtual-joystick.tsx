import { useEffect, useRef, useState } from 'react';
import type { Viewer } from '@endfield/noclip-viewer/host';
import styles from './camera-bar.module.scss';

const DEAD_ZONE = 0.2;

/** Game-style analog stick. The base follows the touch origin and fades after release. */
export function VirtualJoystick({
    controls,
    label = 'Move',
}: {
    controls: Pick<Viewer['controls'], 'setTouchMove'>;
    label?: string;
}) {
    const surface = useRef<HTMLDivElement>(null);
    const pointer = useRef<number | null>(null);
    const origin = useRef({ x: 0, y: 0 });
    const [position, setPosition] = useState({ x: 0, y: 0 });
    const [knob, setKnob] = useState({ x: 0, y: 0 });
    const [active, setActive] = useState(false);

    const release = () => {
        controls.setTouchMove([0, 0]);
        pointer.current = null;
        setKnob({ x: 0, y: 0 });
        setActive(false);
    };
    useEffect(() => {
        window.addEventListener('blur', release);
        document.addEventListener('visibilitychange', release);
        return () => {
            window.removeEventListener('blur', release);
            document.removeEventListener('visibilitychange', release);
            release();
        };
    }, [controls]);

    const update = (clientX: number, clientY: number) => {
        const radius = 44;
        const dx = clientX - origin.current.x;
        const dy = clientY - origin.current.y;
        const distance = Math.hypot(dx, dy);
        const scale = distance > radius ? radius / distance : 1;
        const x = dx * scale;
        const y = dy * scale;
        setKnob({ x, y });
        const normalized = Math.min(1, Math.hypot(x, y) / radius);
        if (normalized <= DEAD_ZONE) {
            controls.setTouchMove([0, 0]);
            return;
        }
        const strength = (normalized - DEAD_ZONE) / (1 - DEAD_ZONE);
        controls.setTouchMove([
            (x / radius) * (strength / normalized),
            (-y / radius) * (strength / normalized),
        ]);
    };

    return (
        <div
            ref={surface}
            className={styles.joystickSurface}
            onPointerDown={(event) => {
                if (event.pointerType !== 'touch' || pointer.current !== null)
                    return;
                event.preventDefault();
                event.stopPropagation();
                surface.current?.setPointerCapture(event.pointerId);
                pointer.current = event.pointerId;
                const bounds = surface.current?.getBoundingClientRect();
                if (!bounds) return;
                origin.current = { x: event.clientX, y: event.clientY };
                setPosition({
                    x: event.clientX - bounds.left,
                    y: event.clientY - bounds.top,
                });
                setKnob({ x: 0, y: 0 });
                setActive(true);
                update(event.clientX, event.clientY);
            }}
            onPointerMove={(event) => {
                if (
                    event.pointerId !== pointer.current ||
                    !surface.current?.hasPointerCapture(event.pointerId)
                )
                    return;
                event.preventDefault();
                update(event.clientX, event.clientY);
            }}
            onPointerUp={(event) => {
                if (event.pointerId !== pointer.current) return;
                event.preventDefault();
                surface.current?.releasePointerCapture(event.pointerId);
                release();
            }}
            onPointerCancel={release}
        >
            <div
                className={`${styles.joystick} ${active ? styles.joystickActive : ''}`}
                role='application'
                aria-label={label}
                style={{ left: position.x, top: position.y }}
            >
                <span
                    className={styles.joystickKnob}
                    style={{
                        transform: `translate(calc(-50% + ${knob.x}px), calc(-50% + ${knob.y}px))`,
                    }}
                />
            </div>
        </div>
    );
}
