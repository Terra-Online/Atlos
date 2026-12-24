import { useEffect, useRef, useState, type ReactNode } from 'react';
import styles from './progress.module.scss';

export default function WindowList<T>({
    items,
    render,
    id,
    height,
    label,
}: {
    items: T[];
    render: (item: T, index: number) => ReactNode;
    id: (item: T) => string | number;
    height: number;
    label: string;
}) {
    const viewport = useRef<HTMLDivElement>(null);
    const [scroll, setScroll] = useState(0);
    const [size, setSize] = useState(640);
    useEffect(() => {
        const node = viewport.current;
        if (!node || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => setSize(node.clientHeight));
        observer.observe(node);
        return () => observer.disconnect();
    }, []);
    const first = Math.max(0, Math.floor(scroll / height) - 3);
    const end = Math.ceil((scroll + size) / height) + 3;
    return (
        <div
            ref={viewport}
            className={styles.viewport}
            onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
        >
            <ol aria-label={label} style={{ height: height * items.length }}>
                {items.slice(first, end).map((item, i) => (
                    <li
                        key={id(item)}
                        aria-posinset={first + i + 1}
                        aria-setsize={items.length}
                        style={{
                            top: (first + i) * height,
                            height: height - 8,
                        }}
                    >
                        {render(item, first + i)}
                    </li>
                ))}
            </ol>
        </div>
    );
}
