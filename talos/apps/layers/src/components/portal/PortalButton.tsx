import type { ComponentPropsWithoutRef } from 'react';
import classNames from 'classnames';
import { RubyText } from '@/locale/RubyText';
import { portalArrowSize } from './portalArrow';
import styles from './portalButton.module.scss';

function PortalContent({ text }: { text: string }) {
    return <>
        <span className={styles.portalArrowSlot} aria-hidden="true">
            <span className={styles.portalArrow} style={portalArrowSize}><i /><i /><i /></span>
        </span>
        <span className={styles.portalLabel}><span><RubyText text={text} /></span></span>
    </>;
}

export function PortalButton({ text, className, onContextMenu, onMouseDown, onDragStart, ...props }:
ComponentPropsWithoutRef<'button'> & { text: string }) {
    return <button {...props} type="button" className={classNames(styles.portalTarget, className)} draggable={false}
        onContextMenu={(event) => { event.preventDefault(); onContextMenu?.(event); }}
        onMouseDown={(event) => { event.preventDefault(); onMouseDown?.(event); }}
        onDragStart={(event) => { event.preventDefault(); onDragStart?.(event); }}>
        <PortalContent text={text} />
    </button>;
}

export function PortalLabel({ text, className, ...props }: ComponentPropsWithoutRef<'div'> & { text: string }) {
    return <div {...props} className={classNames(styles.portalTarget, className)} aria-hidden="true">
        <PortalContent text={text} />
    </div>;
}
