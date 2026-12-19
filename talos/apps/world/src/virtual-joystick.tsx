import { useEffect, useRef, useState } from 'react';
import type { Viewer } from '@endfield/noclip-viewer/host';
import styles from './camera-bar.module.scss';

const DEAD_ZONE = 0.2;

/** A persistent analog touch stick matching the game's circular 0.2 dead zone. */
export function VirtualJoystick({
    controls,
    label = 'Move',
}: {
    controls: Pick<Viewer['controls'], 'setTouchMove'>;
    label?: string;
}) {
    const root = useRef<HTMLDivElement>(null);
    const [knob, setKnob] = useState({ x: 0, y: 0 });

    useEffect(() => {
        const release = () => {
            controls.setTouchMove([0, 0]);
            setKnob({ x: 0, y: 0 });
        };
        window.addEventListener('blur', release);
        document.addEventListener('visibilitychange', release);
        return () => {
            window.removeEventListener('blur', release);
            document.removeEventListener('visibilitychange', release);
            release();
        };
    }, [controls]);

    const update = (clientX: number, clientY: number) => {
        const element = root.current;
        if (!element) return;
        const bounds = element.getBoundingClientRect();
        const radius = Math.min(bounds.width, bounds.height) * 0.34;
        const dx = clientX - (bounds.left + bounds.width / 2);
        const dy = clientY - (bounds.top + bounds.height / 2);
        const rawDistance = Math.hypot(dx, dy);
        const scale = rawDistance > radius ? radius / rawDistance : 1;
        const x = dx * scale;
        const y = dy * scale;
        setKnob({ x, y });
        const distance = Math.hypot(x, y);
        const normalized = Math.min(1, distance / radius);
        if (normalized <= DEAD_ZONE) {
            controls.setTouchMove([0, 0]);
            return;
        }
        const strength = (normalized - DEAD_ZONE) / (1 - DEAD_ZONE);
        controls.setTouchMove([(x / radius) * (strength / normalized), (-y / radius) * (strength / normalized)]);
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
                controls.setTouchMove([0, 0]);
                setKnob({ x: 0, y: 0 });
            }}
            onPointerCancel={() => {
                controls.setTouchMove([0, 0]);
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
