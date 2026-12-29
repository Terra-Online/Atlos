import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DefaultFilterIcon from '@/assets/logos/filter.svg?react';
import styles from '@/pages/markFilter/markFilter.module.scss';
import { useTranslateUI } from '@/locale';
import { useMarkFilterExpanded, useToggleMarkFilterExpanded, useLayoutVersion } from '@/store/uiPrefs';
import { AnimatePresence, motion, useMotionValue, useDragControls } from 'motion/react';
import { animate } from 'motion';
import { useMarkFilterDragContext } from '@/pages/markFilter/reorderCore';
import { commitMarkerFilter } from '@/store/history';
import { useSidebarWindow } from '@/pages/sideBar/windowStore';
import ContextMenu, { type ContextMenuGroup } from '@/component/contextMenu/ContextMenu';
import type { BinderIndex } from '@/data/marker/binder';

type FilterContextMenuTarget = {
    ownerDocument: Document;
    position: { x: number; y: number };
    restoreFocus: HTMLElement | null;
};

interface MarkFilterProps {
    icon?: React.FC<React.SVGProps<SVGSVGElement>> | (() => React.ReactNode);
    title?: string;
    titleSuffix?: React.ReactNode;
    children: React.ReactNode;
    empty?: React.ReactNode;
    // stable id for persisting expanded state
    idKey: string;
    // optional data attribute for visual styling
    dataCategory?: string;
    columns?: 2 | 3 | 4;
    binderIndex?: BinderIndex;
    // Pre-computed from parent so initial render has the correct empty state (prevents CLS)
    initialEmpty?: boolean;
    itemCount: number;
    variant?: 'versionNew';
    reorderable?: boolean;
    typeKeys: string[];
}

const MarkFilter = ({
    icon: CustomIcon,
    title,
    titleSuffix,
    children,
    empty,
    idKey,
    dataCategory,
    columns = 2,
    binderIndex,
    initialEmpty = false,
    itemCount,
    variant,
    reorderable = true,
    typeKeys,
}: MarkFilterProps) => {
    const t = useTranslateUI();
    const windowStore = useSidebarWindow();
    const isExpanded = useMarkFilterExpanded(idKey);
    const layoutVersion = useLayoutVersion();
    const toggleExpandByKey = useToggleMarkFilterExpanded();
    const dragControls = useDragControls();
    const { register, unregister, startDrag, updateDrag, endDrag, orderOf, isDragging, draggingId } = useMarkFilterDragContext();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const y = useMotionValue(0);
    const [contextMenuTarget, setContextMenuTarget] = useState<FilterContextMenuTarget | null>(null);

    const isSelfDragging = draggingId === idKey;
    const orderIndex = orderOf(idKey);

    // prevent header click toggle when a drag occurred
    const didDragRef = useRef(false);

    const isEmpty = initialEmpty;

    // Auto-collapse only on transitions (empty→non-empty and vice versa).
    // Initialized from pre-computed value so no state change is needed on first render.
    const [autoCollapsed, setAutoCollapsed] = useState(initialEmpty);
    const prevIsEmptyRef = useRef(initialEmpty);
    useEffect(() => {
        const prev = prevIsEmptyRef.current;
        prevIsEmptyRef.current = isEmpty;
        if (!prev && isEmpty) setAutoCollapsed(true);
        if (prev && !isEmpty) setAutoCollapsed(false);
    }, [isEmpty]);

    // Effective expanded state: respect user pref only when filter is non-empty
    const effectiveExpanded = isExpanded && !autoCollapsed;

    // User can explicitly expand an auto-collapsed (empty) filter
    const toggleExpand = () => {
        if (didDragRef.current) return;
        if (autoCollapsed) {
            setAutoCollapsed(false);
            if (!isExpanded) toggleExpandByKey(idKey);
            return;
        }
        toggleExpandByKey(idKey);
    };

    const closeContextMenu = useCallback(() => {
        setContextMenuTarget((current) => {
            current?.restoreFocus?.focus({ preventScroll: true });
            return null;
        });
    }, []);
    const openCategoryContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
        if (event.altKey) return;
        event.preventDefault();
        event.stopPropagation();
        const target = event.target instanceof HTMLElement ? event.target : null;
        const rect = event.currentTarget.getBoundingClientRect();
        const hasPointerPosition = event.clientX !== 0 || event.clientY !== 0;
        setContextMenuTarget({
            ownerDocument: event.currentTarget.ownerDocument,
            position: hasPointerPosition
                ? { x: event.clientX, y: event.clientY }
                : { x: rect.left, y: rect.bottom },
            restoreFocus: target,
        });
    }, []);
    const contextMenuGroups = useMemo<ContextMenuGroup[]>(() => [{
        id: 'filter',
        items: [
            {
                id: 'select-category-filters',
                label: String(t('contextMenu.selectAllCategoryFilters')),
                onSelect: () => {
                    commitMarkerFilter(`Show all filters in ${idKey}`, { activate: typeKeys });
                },
            },
            {
                id: 'deselect-category-filters',
                label: String(t('contextMenu.deselectAllCategoryFilters')),
                onSelect: () => {
                    commitMarkerFilter(`Hide all filters in ${idKey}`, { deactivate: typeKeys });
                },
            },
        ],
    }], [idKey, t, typeKeys]);

    // Keep the collapsing tree for the original transition, then release its subscriptions.
    const [retained, setRetained] = useState(effectiveExpanded);
    useEffect(() => {
        if (effectiveExpanded) { setRetained(true); return undefined; }
        const timer = window.setTimeout(() => setRetained(false), 500);
        return () => window.clearTimeout(timer);
    }, [effectiveExpanded]);
    const shouldRenderChildren = effectiveExpanded || retained;
    const [isMounted, setIsMounted] = useState(false);
    // Suppress layout animation during initial hydration/registration phase to prevent CLS.
    // Double-rAF ensures all initial register() effects have settled before spring is enabled.
    const [layoutAnimReady, setLayoutAnimReady] = useState(false);

    useEffect(() => {
        setIsMounted(true);
        let raf1 = 0, raf2 = 0;
        raf1 = requestAnimationFrame(() => {
            raf2 = requestAnimationFrame(() => setLayoutAnimReady(true));
        });
        return () => {
            cancelAnimationFrame(raf1);
            cancelAnimationFrame(raf2);
        };
    }, []);
    
    // register for reorder measurements
    useEffect(() => {
        if (!reorderable) return undefined;
        const getLayout = () => {
            const r = containerRef.current?.getBoundingClientRect();
            const top = r?.top ?? 0;
            const height = r?.height ?? 0;
            const center = top + height / 2;
            return { top, height, bottom: top + height, center };
        };
        register?.(idKey, getLayout);
        return () => unregister?.(idKey);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [idKey, reorderable]);

    const onDragStart = () => {
        didDragRef.current = true;
        startDrag?.(idKey);
    };
    const onDrag = (_event: unknown, info: { offset: { y: number } }) => {
        // Motion's offset is measured from drag start and is independent of
        // layout projection animations triggered by a reorder.
        updateDrag?.(idKey, info.offset.y);
    };
    const onDragEnd = () => {
        // animate back translation; flex order will finalize position
        animate(y, 0, { type: 'spring', stiffness: 700, damping: 40 });
        endDrag?.();
        // reset drag guard after a tick to allow next click
        setTimeout(() => {
            didDragRef.current = false;
        }, 0);
    };

    const scale = isDragging && !isSelfDragging ? 0.98 : 1;
    const contentColumnsStyle = binderIndex
        ? undefined
        : { gridTemplateColumns: `var(--mark-filter-columns, repeat(${columns}, minmax(0, 1fr)))` };
    const containerClassName = [
        styles.markFilterContainer,
        variant ? styles[variant] : '',
        isSelfDragging ? styles.dragging : '',
    ].filter(Boolean).join(' ');

    return (
    <>
    <motion.div
            ref={containerRef}
            data-category={dataCategory} // Added data-category attribute for UserGuide selection
            data-filter-variant={variant}
            className={containerClassName}
            layout="position"
            onLayoutAnimationComplete={() => windowStore?.measure(true)}
            layoutDependency={`${effectiveExpanded}:${isEmpty}:${itemCount}:${orderIndex}:${columns}:${binderIndex}:${reorderable}:${variant}:${title}:${layoutVersion}`}
            style={{ y, zIndex: isSelfDragging ? 1000 : 1, order: reorderable ? (isEmpty ? 1001 : 1) + orderIndex : -1, touchAction: 'pan-y' }}
            drag={isMounted && reorderable ? "y" : false}
            dragControls={isMounted && reorderable ? dragControls : undefined}
            dragListener={false}
            dragElastic={0.05}
            dragMomentum={false}
            onDragStart={onDragStart}
            onDrag={onDrag}
            onDragEnd={onDragEnd}
            onContextMenu={openCategoryContextMenu}
            animate={{ scale }}
            transition={{
                layout: layoutAnimReady
                    ? { type: 'spring', stiffness: 500, damping: 40 }
                    : { duration: 0 },
                scale: { duration: 0.15 },
                y: { type: 'spring', stiffness: 700, damping: 40 },
            }}
        >
        <div
                className={`${styles.filterHeader} ${effectiveExpanded ? styles.expanded : ''}`}
                data-filter-header="true"
                onClick={toggleExpand}
            >
                <div 
                    className={styles.filterIcon}
                    data-drag-handle="true"
                    onPointerDown={(e) => {
                        e.stopPropagation();
                        if (isMounted && reorderable) dragControls.start(e);
                    }}
                    onClick={(e) => {
                        e.stopPropagation();
                    }}
                    style={{ cursor: reorderable ? (isSelfDragging ? 'grabbing' : 'grab') : 'default', touchAction: 'none' }}
                >
                    {CustomIcon ? (
                        typeof CustomIcon === 'function' ? (
                            <CustomIcon className={styles.icon} data-ctgr={dataCategory}/>
                        ) : (
                            CustomIcon
                        )
                    ) : (
                        <DefaultFilterIcon className={styles.icon} data-ctgr={dataCategory}/>
                    )}
                </div>
                <div className={styles.filterTitle}>
                    <span>{title ?? t('markFilter.title')}</span>
                    {titleSuffix}
                </div>
                <div className={styles.toggleIcon}>
                    <svg
                        viewBox='0 0 24 24'
                        className={effectiveExpanded ? styles.expanded : ''}
                    >
                        <path d='M0,10.3923L18,0v20.7846L0,10.3923Z' />
                    </svg>
                </div>
            </div>

            <div
                className={`${styles.filterContent} ${effectiveExpanded ? styles.expanded : ''}`}
                data-filter-content="true"
                data-expanded={effectiveExpanded ? 'true' : 'false'}
                inert={!effectiveExpanded}
            >
                <div
                    className={`${styles.contentInner} ${effectiveExpanded ? styles.visible : ''} ${binderIndex ? styles.binderLayout : ''}`}
                    style={contentColumnsStyle}
                >
                    {shouldRenderChildren && (
                        <>
                            {children}
                            {isEmpty && (
                                empty ?? (
                                    <div className={`${styles.placeholderContent} ${styles.markEmpty}`}>
                                        <p>{t('markFilter.emptyTitle')}</p>
                                        <p dangerouslySetInnerHTML={{ __html: String(t('markFilter.emptyDesc')) }} />
                                    </div>
                                )
                            )}
                        </>
                    )}
                </div>
            </div>
        </motion.div>
        <AnimatePresence>
            {contextMenuTarget && (
                <ContextMenu
                    key={`${contextMenuTarget.position.x}:${contextMenuTarget.position.y}`}
                    ownerDocument={contextMenuTarget.ownerDocument}
                    position={contextMenuTarget.position}
                    groups={contextMenuGroups}
                    onDismiss={closeContextMenu}
                />
            )}
        </AnimatePresence>
    </>
    );
};

export default MarkFilter;
