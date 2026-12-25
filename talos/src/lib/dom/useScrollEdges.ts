import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

interface Options {
    targetRef: RefObject<HTMLElement | null>;
    contentRef?: RefObject<HTMLElement | null>;
    ownerDocument: Document | null;
    active?: boolean;
    onMeasure?: (viewport: HTMLElement) => void;
}

export function useScrollEdges(options: Options) {
    const { start, end } = useOverflow(options, false);
    return { top: start, bottom: end };
}

export function useHorizontalEdges(options: Options) {
    const { start, end } = useOverflow(options, true);
    return { left: start, right: end };
}

function useOverflow({ targetRef, contentRef, ownerDocument, onMeasure, active = true }: Options, horizontal: boolean) {
    const [edges, setEdges] = useState({ start: false, end: false });
    const previous = useRef(edges);

    useLayoutEffect(() => {
        const viewport = targetRef.current;
        if (!active || !viewport) return;
        const view = viewport.ownerDocument.defaultView ?? ownerDocument?.defaultView ?? window;
        let frame: number | undefined;
        const rtl = horizontal && view.getComputedStyle(viewport).direction === 'rtl';
        const update = () => {
            const offset = horizontal ? Math.abs(viewport.scrollLeft) : viewport.scrollTop;
            const range = horizontal
                ? viewport.scrollWidth - viewport.clientWidth
                : viewport.scrollHeight - viewport.clientHeight;
            const start = rtl ? offset < range - 1 : offset > 1;
            const end = rtl ? offset > 1 : offset < range - 1;
            onMeasure?.(viewport);
            if (start === previous.current.start && end === previous.current.end) return;
            previous.current = { start, end };
            setEdges(previous.current);
        };
        const schedule = () => {
            if (frame !== undefined) return;
            frame = view.requestAnimationFrame(() => {
                frame = undefined;
                update();
            });
        };

        update();
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
        observer?.observe(viewport);
        // A scroller at a fixed height keeps the same box when its content grows.
        const content = contentRef?.current;
        if (content) observer?.observe(content);
        viewport.addEventListener('scroll', schedule, { passive: true });
        return () => {
            if (frame !== undefined) view.cancelAnimationFrame(frame);
            observer?.disconnect();
            viewport.removeEventListener('scroll', schedule);
        };
    }, [active, contentRef, horizontal, onMeasure, ownerDocument, targetRef]);

    return edges;
}
