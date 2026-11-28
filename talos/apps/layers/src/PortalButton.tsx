import type { ComponentPropsWithoutRef } from 'react';
import classNames from 'classnames';
import { RubyText } from '@/locale/RubyText';
import { portalArrowSize } from './portalArrow';
import styles from './layers.module.scss';

export function PortalButton({ text, className, ...props }: ComponentPropsWithoutRef<'button'> & { text: string }) {
    return <button {...props} type="button" className={classNames(styles.portalTarget, className)}>
        <span className={styles.portalArrowSlot} aria-hidden="true">
            <span className={styles.portalArrow} style={portalArrowSize}><i /><i /><i /></span>
        </span>
        <span className={styles.portalLabel}><span><RubyText text={text} /></span></span>
    </button>;
}
