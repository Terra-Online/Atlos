import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import AdaptiveLinearBlur from '@/component/effects/AdaptiveLinearBlur';
import { useScrollEdges } from '@/lib/dom/useScrollEdges';
import { useAppDocument } from '@/platform/pictureInPicture';
import styles from '@/component/feed/Feed.module.scss';

type ListRef = RefObject<HTMLDivElement | null>;

export default function Feed({
    children,
    listRef,
    resetKey,
    fadeSurfaceColor,
    footer,
}: {
    children: ReactNode;
    listRef?: ListRef;
    resetKey?: string;
    fadeSurfaceColor?: string;
    footer?: ReactNode;
}) {
    const localRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const ref = listRef ?? localRef;
    const ownerDocument = useAppDocument();

    useLayoutEffect(() => {
        const list = ref.current;
        if (list && resetKey !== undefined) list.scrollTop = 0;
    }, [ref, resetKey]);

    const { bottom } = useScrollEdges({ targetRef: ref, contentRef, ownerDocument });
    const fade = (
        <AdaptiveLinearBlur
            targetRef={ref}
            visible={bottom}
            side="bottom"
            strength={6}
            surfaceColor={fadeSurfaceColor}
            className={`${styles.listBottomBlur} ${bottom ? styles.visible : ''}`}
        />
    );

    return (
        <div className={styles.listViewport}>
            <div className={styles.notificationList} role="tabpanel" ref={ref}>
                <div className={styles.listContent} ref={contentRef}>
                    {children}
                </div>
                {footer && (
                    <div className={styles.stickyFooter}>
                        {fade}
                        {footer}
                    </div>
                )}
            </div>
            {!footer && fade}
        </div>
    );
}
