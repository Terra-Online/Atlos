import { useLayoutEffect, useRef, type ReactNode } from 'react';
import classNames from 'classnames';
import fades from '@/component/effects/AdaptiveLinearBlur.module.scss';
import { useScrollEdges } from '@/lib/dom/useScrollEdges';
import { useAppDocument } from '@/platform/pictureInPicture';
import styles from './regionSwitch.module.scss';

interface Props {
    open: boolean;
    phase: string;
    selectedIndex: number;
    children: ReactNode;
}

/** Share the space above the drawer between region, floor and imagery menus. */
export function SwitchFlyout({ open, phase, selectedIndex, children }: Props) {
    const ref = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const list = ref.current;
        const panel = list?.parentElement;
        const anchor = panel?.parentElement;
        const view = list?.ownerDocument.defaultView;
        if (!open || !list || !panel || !anchor || !view) return;
        const shell = anchor.closest('[data-map-renderer]');
        const bottomBar = shell?.querySelector<HTMLElement>(
            '[data-sidebar-layout="mobile"] [data-drawer="panel"], [data-layer-mobile-hud]',
        );
        const group = anchor.closest('[data-snap]');
        let frame = 0;
        let lastHeight = -1;
        const position = () => {
            const style = view.getComputedStyle(panel);
            const top = parseFloat(style.getPropertyValue('--region-menu-top')) || 8;
            const edge = view.innerHeight - (parseFloat(style.getPropertyValue('--region-menu-bottom')) || 0);
            const bar = bottomBar?.getBoundingClientRect();
            // The drawer can move beside an open picker during rotation.
            const bounds = panel.getBoundingClientRect();
            const overlaps = bar?.height && bar.left < bounds.right && bar.right > bounds.left;
            const bottom = Math.min(edge, overlaps ? bar.top : edge) - 8;
            const limit = Math.max(0, Math.floor(bottom - top));
            const rect = anchor.getBoundingClientRect();
            const center = rect.top + rect.height / 2;
            const resize = lastHeight !== limit;
            if (resize) {
                list.style.maxHeight = `${limit}px`;
                lastHeight = limit;
            }
            const half = list.offsetHeight / 2;
            const shift = Math.max(top + half - center, Math.min(0, bottom - half - center));
            panel.style.translate = `0 ${shift}px`;

            // Scroll only the menu. scrollIntoView can move the document behind Safari's bars.
            if (resize && selectedIndex >= 0) {
                const selected = list.querySelectorAll('button')[selectedIndex];
                if (selected) {
                    const start = selected.offsetTop;
                    const end = start + selected.offsetHeight;
                    if (start < list.scrollTop || end > list.scrollTop + list.clientHeight) {
                        list.scrollTop = (start + end - list.clientHeight) / 2;
                    }
                }
            }
            // A position-only transition does not trigger ResizeObserver.
            if (!frame && group && anchor.parentElement?.getAnimations?.().some(a => a.playState === 'running')) {
                frame = view.requestAnimationFrame(() => { frame = 0; position(); });
            }
        };
        position();
        const observer = view.ResizeObserver && new view.ResizeObserver(position);
        observer?.observe(list);
        if (bottomBar) observer?.observe(bottomBar);
        if (group) observer?.observe(group);
        view.addEventListener('resize', position);
        return () => {
            observer?.disconnect();
            view.removeEventListener('resize', position);
            view.cancelAnimationFrame(frame);
        };
    }, [open, selectedIndex]);

    const edges = useScrollEdges({ targetRef: ref, ownerDocument: useAppDocument(), active: open });
    return (
        <div className={styles.subregionSwitchContainer} data-state={phase}
            inert={!open} aria-hidden={!open} onClick={event => event.stopPropagation()}>
            <div ref={ref} className={classNames(styles.subregionSwitch, (edges.top || edges.bottom) && fades.maskTarget)}
                data-fade-top={edges.top} data-fade-bottom={edges.bottom}>
                {children}
            </div>
        </div>
    );
}
