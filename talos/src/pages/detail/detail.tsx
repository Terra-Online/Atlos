import { usePresence } from '@/lib/dom/usePresence';
import { useAppDocument } from '@/platform/pictureInPicture';
import { useFontRegion } from '@/locale/useFontRegion';
import React, { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import styles from '@/pages/detail/detail.module.scss';
import { PillButton } from '@/component/button/button';
import Modal from '@/component/modal/modal';
import { TabView, type TabViewItem } from '@/component/tabView';
import PopoverTooltip from '@/component/popover/popover';
import OverflowPopoverText from '@/component/popover/OverflowPopoverText';
import Uploader from '@/pages/uploader/uploader';
import Comments, { CommentExcerpt } from '@/pages/detail/comment/Comments';
import { flatList } from '@/pages/detail/comment/commentsTree';
import { useAutoTrans } from '@/pages/detail/comment/useAutoTrans';
import { useCollectionRate, formatCollectionRate, collectionTolerance } from '@/pages/detail/useCollectionRate';

import parse from 'html-react-parser';
import { getItemIconUrl, getFileContentUrl, fetchArchiveFile } from '@/services/assets/resource';
import { parseArchiveJsonResponse, createArchiveHtmlParserOptions, archiveVisibleText } from '@/pages/detail/archiveFullText';
import { getLoadedRegionMarkers, loadRegionMarkers, MARKER_TYPE_DICT } from '@/data/marker';
import { usePointShareLink } from '@/pages/share/usePointShareLink';
import useRegion from '@/store/region';
import { useAuthStore } from '@/store/auth';
import { listUGCComments, resolveUGCUploadTarget, type UGCComment, type UGCCommentNode } from '@/services/ugc/client';

import BossIcon from '@/assets/images/category/boss.svg?react';
import CollectionIcon from '@/assets/images/category/collection.svg?react';
import ExplorationIcon from '@/assets/images/category/exploration.svg?react';
import CombatIcon from '@/assets/images/category/combat.svg?react';
import FacilityIcon from '@/assets/images/category/facility.svg?react';
import MobIcon from '@/assets/images/category/mob.svg?react';
import NaturalIcon from '@/assets/images/category/natural.svg?react';
import NpcIcon from '@/assets/images/category/npc.svg?react';
import ValuableIcon from '@/assets/images/category/valuable.svg?react';
import ArchivesIcon from '@/assets/images/category/archives.svg?react';
import CollectAllIcon from '@/assets/logos/collectall.svg?react';
import GeneralInfoIcon from '@/assets/logos/general_info.svg?react';
import CommentIcon from '@/assets/logos/comment.svg?react';

import {
    useMarkerStore,
    useRegionMarkerCount,
    useWorldMarkerCount,
    useSubregionMarkerCount,
} from '@/store/marker.ts';
import {
    useDisplayedPointProgress,
} from '@/store/guideProgress';
import { commitPointProgress } from '@/store/history';
import { resolveMarkerBulkTargets } from '@/services/map/markerBulkActions';
import classNames from 'classnames';
import { useTranslateGame, useTranslateUI, useLocale } from '@/locale';
import { SUBREGION_TO_REGION_MAP } from '@/services/routing/protocol';
import type { MapScope } from '@/services/routing/mapView';
import LayerPreview from './LayerPreview';

// Category icon mapping
const CATEGORY_ICON_MAP: Record<string, React.FC<React.SVGProps<SVGSVGElement>>> = {
    boss: BossIcon,
    collection: CollectionIcon,
    archives: ArchivesIcon,
    combat: CombatIcon,
    facility: FacilityIcon,
    mob: MobIcon,
    natural: NaturalIcon,
    npc: NpcIcon,
    valuable: ValuableIcon,
    exploration: ExplorationIcon,
};

type DetailTab = 'general' | 'comments';

interface DetailProps {
    inline?: boolean;
    className?: string;
    suspended?: boolean;
    onPreviewLayer?: (scope: MapScope) => void;
}

const DETAIL_EXIT_DURATION_MS = 300;
const COLLECT_ALL_CONFIRM_MIN_DELAY_MS = 300;
const COLLECT_ALL_CONFIRM_EXPIRE_MS = 2_000;

const parseCssPixelValue = (value: string): number => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
};

const getElementMaxHeight = (element: HTMLElement): number => {
    const { maxHeight } = window.getComputedStyle(element);
    if (!maxHeight || maxHeight === 'none') return Number.POSITIVE_INFINITY;
    const parsed = parseCssPixelValue(maxHeight);
    return parsed > 0 ? parsed : Number.POSITIVE_INFINITY;
};

const getElementNaturalHeight = (element: HTMLElement): number => {
    const style = window.getComputedStyle(element);
    const paddingHeight = parseCssPixelValue(style.paddingTop) + parseCssPixelValue(style.paddingBottom);
    const gap = parseCssPixelValue(style.rowGap || style.gap);
    const children = Array.from(element.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
    const childrenHeight = children.reduce((sum, child) => {
        const childStyle = window.getComputedStyle(child);
        return sum
            + child.getBoundingClientRect().height
            + parseCssPixelValue(childStyle.marginTop)
            + parseCssPixelValue(childStyle.marginBottom);
    }, 0);
    return paddingHeight + childrenHeight + gap * Math.max(0, children.length - 1);
};

const getTopRatedComment = (comments: UGCCommentNode[]): UGCComment | null => {
    const allComments = flatList(comments).filter((comment): comment is UGCComment => comment.type === 'comment');
    if (allComments.length === 0) return null;
    return allComments.reduce((topComment, comment) => (
        comment.score > topComment.score ? comment : topComment
    ));
};

export const Detail = ({ inline = false, className, suspended = false, onPreviewLayer }: DetailProps) => {
    const ownerDocument = useAppDocument();
    /**
     * @type {import('../mapContainer/store/marker.type').IMarkerData}
     */
    const currentPoint = useMarkerStore((state) => state.currentActivePoint);
    const commentOpenRequest = useMarkerStore((state) => state.commentOpenRequest);
    const currentPointId = currentPoint?.id;
    const currentPointType = currentPoint?.type;
    const isImageUploadable = Boolean(currentPoint && resolveUGCUploadTarget(currentPoint));
    const { counts, loading: rateLoading } = useCollectionRate(isImageUploadable ? currentPointId : undefined);
    const pointsRecord = useDisplayedPointProgress();
    const currentRegion = useRegion((state) => state.currentRegionKey);
    const isCollected = currentPoint
        ? pointsRecord.includes(currentPoint.id)
        : false;

    const categorySubKey = currentPoint ? MARKER_TYPE_DICT[currentPoint.type]?.category?.sub : undefined;
    const CategoryIcon = categorySubKey ? CATEGORY_ICON_MAP[categorySubKey] : undefined;
    
    const typeEntry = currentPoint ? MARKER_TYPE_DICT[currentPoint.type] : undefined;
    const iconKey = typeEntry?.icon ?? (currentPoint ? currentPoint.type : 'UKN');
    const iconUrl = getItemIconUrl(iconKey);
    const isFilesType = typeEntry?.category?.main === 'files';

    const tGame = useTranslateGame();
    const tUI = useTranslateUI();
    const locale = useLocale();
    const pointNameRaw = tGame(`markerType.key.${currentPoint?.type}`);
    const pointName = typeof pointNameRaw === 'string' && pointNameRaw.trim()
        ? pointNameRaw
        : (currentPoint?.type ?? '');
    const { copiedPopupVisible, copyPointShareUrl } = usePointShareLink(currentPoint);
    const collectionRateText = counts ? formatCollectionRate(counts) : '--';
    const tolerance = counts && collectionTolerance(counts);
    const [ratePrefix, rateSuffix] = tUI('detail.collectionRateSource').split('{nums}');
    const confidence = tUI('detail.collectionRateConfidence');
    const rateDescription = tolerance
        ? `${ratePrefix}${tolerance.main} ${tolerance.upper} ${tolerance.lower}${confidence}${rateSuffix ?? ''}`
        : '';
    const collectionRatePopover = tolerance && (
        <>{ratePrefix}<span className={styles.rateEstimate} dir="ltr">
            {tolerance.main}
            <span className={styles.rateTolerance}>
                <sup>{tolerance.upper}</sup>
                <sub>{tolerance.lower}</sub>
            </span>
        </span>{confidence}{rateSuffix}</>
    );
    const [activeTab, setActiveTab] = useState<DetailTab>('general');

    // Archive full-text state — content may be plain text and/or HTML (<i>, <del>, <img>, …)
    const [hasFullText, setHasFullText] = useState(false);
    const [textModalOpen, setTextModalOpen] = useState(false);
    const [fullTextContent, setFullTextContent] = useState<string | null>(null);
    const [isLoadingFullText, setIsLoadingFullText] = useState(false);
    const accountVersion = useAuthStore((state) => state.sessionVersion);
    const highlightScope = currentPointId ? `general:${currentPointId}:${accountVersion}` : '';
    const [highlight, setHighlight] = useState<{ scope: string; comment: UGCComment } | null>(null);
    const highlightComment = highlight?.scope === highlightScope ? highlight.comment : null;
    const highlightComments = useMemo(
        () => highlightComment ? [highlightComment] : [],
        [highlightComment],
    );
    const setHighlightComments = useCallback((action: React.SetStateAction<UGCCommentNode[]>) => {
        setHighlight((current) => {
            // A translation that finishes after an account change belongs only to its original excerpt.
            if (current?.scope !== highlightScope) return current;
            const next = (typeof action === 'function' ? action([current.comment]) : action)[0];
            return next?.type === 'comment' ? { scope: highlightScope, comment: next } : null;
        });
    }, [highlightScope]);

    useAutoTrans({
        comments: highlightComments,
        enabled: Boolean(highlightComment),
        locale,
        scopeKey: highlightScope,
        setComments: setHighlightComments,
    });

    // GET + validate JSON (HEAD is unreliable: Vite may return 200 + index.html for missing paths)
    useEffect(() => {
        setHasFullText(false);
        setFullTextContent(null);
        setTextModalOpen(false);
        if (!isFilesType || !currentPoint) return;
        const url = getFileContentUrl(locale, currentPoint.type);
        const controller = new AbortController();
        fetchArchiveFile(url, controller.signal)
            .then((res) => parseArchiveJsonResponse(res))
            .then((content) => {
                if (controller.signal.aborted) return;
                if (content !== null) {
                    setHasFullText(true);
                    setFullTextContent(content);
                }
            })
            .catch(() => { /* network / abort */ });
        return () => controller.abort();
    }, [isFilesType, currentPoint, locale]);

    useEffect(() => {
        setHighlight(null);
        if (!currentPointId) return undefined;

        let disposed = false;
        void listUGCComments(currentPointId)
            .then((comments) => {
                if (disposed || useAuthStore.getState().sessionVersion !== accountVersion) return;
                const comment = getTopRatedComment(comments);
                if (comment) setHighlight({ scope: highlightScope, comment });
            })
            .catch(() => { /* No excerpt for an unavailable read. */ });

        return () => {
            disposed = true;
        };
    }, [accountVersion, currentPointId, highlightScope]);

    const handleOpenFullText = useCallback(async () => {
        if (!currentPoint) return;
        setTextModalOpen(true);
        if (fullTextContent !== null) return; // already loaded by effect
        setIsLoadingFullText(true);
        try {
            const url = getFileContentUrl(locale, currentPoint.type);
            const res = await fetchArchiveFile(url);
            const content = await parseArchiveJsonResponse(res);
            if (content !== null) setFullTextContent(content);
        } catch { /* ignore */ } finally {
            setIsLoadingFullText(false);
        }
    }, [currentPoint, locale, fullTextContent]);

    const archiveJsonUrl = useMemo(
        () => (isFilesType && currentPoint ? getFileContentUrl(locale, currentPoint.type) : ''),
        [isFilesType, currentPoint, locale],
    );

    const fullTextDom = useMemo(() => {
        if (fullTextContent == null) return null;
        const options = createArchiveHtmlParserOptions(archiveJsonUrl);
        return fullTextContent.split(/\r?\n/).map((line, i) => (
            <p key={i}>
                {line.trim() ? parse(line, options) : null}
            </p>
        ));
    }, [fullTextContent, archiveJsonUrl]);

    // const noteContent = currentPoint?.status?.user?.localNote;
    const [detailOpen, setDetailOpen] = useState(false);
    const presence = usePresence({ open: detailOpen && Boolean(currentPoint), exitDuration: DETAIL_EXIT_DURATION_MS, ownerDocument });
    const detailPhase = presence.phase === 'unmounted' ? 'hidden' : presence.phase;
    const detailPresent = presence.present && Boolean(currentPoint);
    const ref = useRef<HTMLDivElement | null>(null);
    const fontRef = useFontRegion([
        { faces: ['db'], text: pointName, localized: 'game' },
        { faces: ['b'], text: '' },
        { faces: ['h', 'r'], text: '' },
    ], { scope: 'background' });
    const setDetailRef = useCallback((element: HTMLDivElement | null) => {
        ref.current = element;
        fontRef(element);
    }, [fontRef]);
    const fullTextFontText = useMemo(() => archiveVisibleText(fullTextContent || ''), [fullTextContent]);
    const headerRef = useRef<HTMLDivElement | null>(null);
    const tabsRef = useRef<HTMLDivElement | null>(null);
    const contentRef = useRef<HTMLDivElement | null>(null);
    const generalPanelRef = useRef<HTMLDivElement | null>(null);
    const commentsPanelRef = useRef<HTMLDivElement | null>(null);
    const [hasOpenedComments, setHasOpenedComments] = useState(false);

    useLayoutEffect(() => {
        if (inline || !detailPresent || suspended) return;
        const app = ref.current?.closest('.app');
        if (!app) return;
        app.setAttribute('data-map-point-detail-floating', 'true');
        return () => app.removeAttribute('data-map-point-detail-floating');
    }, [inline, detailPresent, suspended, ownerDocument]);

    const updateDetailHeight = useCallback(() => {
        const container = ref.current;
        const header = headerRef.current;
        const tabs = tabsRef.current;
        const content = contentRef.current;
        const view = ownerDocument?.defaultView;
        const activePanel = activeTab === 'comments' ? commentsPanelRef.current : generalPanelRef.current;
        if (!container || !header || !tabs || !content || !activePanel || !view) return;

        const headerHeight = header.getBoundingClientRect().height;
        const tabsHeight = tabs.getBoundingClientRect().height;
        const commentsList = activeTab === 'comments'
            ? activePanel.querySelector<HTMLElement>('[data-comment-list="true"]')
            : null;
        const commentsPanel = commentsList?.parentElement instanceof HTMLElement ? commentsList.parentElement : null;
        const commentsPanelMinHeight = commentsPanel
            ? parseCssPixelValue(window.getComputedStyle(commentsPanel).minHeight)
            : 0;
        const commentsInput = commentsPanel?.querySelector<HTMLElement>('[data-comment-input="true"]');
        const inputStyle = commentsInput ? window.getComputedStyle(commentsInput) : null;
        const inputHeight = commentsInput && inputStyle
            ? commentsInput.getBoundingClientRect().height
                + parseCssPixelValue(inputStyle.marginTop) + parseCssPixelValue(inputStyle.marginBottom)
            : 0;
        const activePanelHeight = commentsList
            ? Math.max(
                Math.max(getElementNaturalHeight(commentsList), parseCssPixelValue(window.getComputedStyle(commentsList).minHeight))
                    + inputHeight,
                commentsPanelMinHeight,
            )
            : activePanel.scrollHeight;
        const naturalHeight = headerHeight + tabsHeight + activePanelHeight;
        const maxHeight = Math.max(0, Math.min(view.innerHeight * 0.8, getElementMaxHeight(container)));
        const nextHeight = Math.ceil(Math.min(naturalHeight, maxHeight));
        const panelHeight = `${nextHeight}px`;
        const contentHeight = `${Math.max(0, nextHeight - headerHeight - tabsHeight)}px`;
        // Inline values cache the last measurement for this particular mounted panel.
        if (container.style.getPropertyValue('--detail-panel-height') !== panelHeight) {
            container.style.setProperty('--detail-panel-height', panelHeight);
        }
        if (container.style.getPropertyValue('--detail-content-height') !== contentHeight) {
            container.style.setProperty('--detail-content-height', contentHeight);
        }
    }, [activeTab, ownerDocument]);
    
    // 当 currentPoint 更新时，显示 detail
    useEffect(() => {
        if (currentPoint) {
            setDetailOpen(true);
        }
    }, [currentPoint]);

    // const handleNextPoint = () => addPoint(currentPoint.id);

    // marks
    const worldCnt = useWorldMarkerCount(currentPoint?.type);
    const regionCnt = useRegionMarkerCount(currentPoint?.type);
    const subCnt = useSubregionMarkerCount(currentPoint?.type, currentPoint?.subregId);

    const statItems = useMemo(
        () => [
            { label: tUI('detail.stat.world'), data: worldCnt, index: 0 },
            { label: tUI('detail.stat.main'), data: regionCnt, index: 1 },
            { label: tUI('detail.stat.sub'), data: subCnt, index: 2 },
        ],
        [worldCnt, regionCnt, subCnt, tUI],
    );

    useLayoutEffect(() => {
        if (!detailPresent) return;
        updateDetailHeight();
    }, [className, currentPointId, detailPresent, updateDetailHeight]);

    useEffect(() => {
        if (suspended) setTextModalOpen(false);
    }, [suspended]);

    useEffect(() => {
        const view = ownerDocument?.defaultView;
        if (!detailPresent || !view) return;
        let frameId: number | undefined;
        const scheduleUpdate = () => {
            if (frameId !== undefined) return;
            frameId = view.requestAnimationFrame(() => {
                frameId = undefined;
                updateDetailHeight();
            });
        };
        const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(scheduleUpdate);
        if (headerRef.current) resizeObserver?.observe(headerRef.current);
        if (tabsRef.current) resizeObserver?.observe(tabsRef.current);
        const activePanel = activeTab === 'comments' ? commentsPanelRef.current : generalPanelRef.current;
        // The comments viewport uses our measured height. Observe its composer instead.
        const naturalBox = activeTab === 'comments'
            ? activePanel?.querySelector('[data-comment-input="true"]')
            : activePanel;
        if (naturalBox) resizeObserver?.observe(naturalBox);

        const mutationObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(scheduleUpdate);
        if (activePanel) {
            mutationObserver?.observe(activePanel, {
                childList: true,
                characterData: true,
                subtree: true,
            });
        }
        view.addEventListener('resize', scheduleUpdate);
        return () => {
            if (frameId !== undefined) view.cancelAnimationFrame(frameId);
            resizeObserver?.disconnect();
            mutationObserver?.disconnect();
            view.removeEventListener('resize', scheduleUpdate);
        };
    }, [activeTab, currentPointId, detailPresent, hasOpenedComments, updateDetailHeight, ownerDocument]);

    useEffect(() => {
        contentRef.current?.scrollTo({ top: 0 });
        generalPanelRef.current?.scrollTo({ top: 0 });
        commentsPanelRef.current?.scrollTo({ top: 0 });
        setActiveTab('general');
        setHasOpenedComments(false);
    }, [currentPoint?.id]);

    const openCommentsTab = useCallback(() => {
        setHasOpenedComments(true);
        setActiveTab('comments');
    }, []);

    useEffect(() => {
        if (commentOpenRequest?.markerId === currentPoint?.id && commentOpenRequest) openCommentsTab();
    }, [commentOpenRequest, currentPoint?.id, openCommentsTab]);

    const openHighlightComment = useCallback(() => {
        if (!currentPoint || !highlightComment) return;
        useMarkerStore.getState().openMarkerComment(currentPoint.id, highlightComment.id);
        openCommentsTab();
    }, [currentPoint, highlightComment, openCommentsTab]);

    const handleHighlightCommentKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openHighlightComment();
    }, [openHighlightComment]);

    const isRegionTypeComplete = currentPoint
        ? regionCnt.total > 0 && regionCnt.collected >= regionCnt.total
        : false;

    const [collectAllConfirmation, setCollectAllConfirmation] = useState<{
        key: string;
        armedAt: number;
    } | null>(null);
    const collectAllConfirmationKey = currentPoint && currentRegion
        ? `${currentPoint.id}:${currentRegion}:${currentPoint.type}`
        : null;
    const collectAllConfirming = Boolean(
        collectAllConfirmationKey
        && collectAllConfirmation?.key === collectAllConfirmationKey,
    );

    useEffect(() => {
        setCollectAllConfirmation(null);
    }, [currentPointId, currentPointType, currentRegion]);

    useEffect(() => {
        if (!collectAllConfirmation) return undefined;
        const remaining = COLLECT_ALL_CONFIRM_EXPIRE_MS
            - (Date.now() - collectAllConfirmation.armedAt);
        const timer = window.setTimeout(
            () => setCollectAllConfirmation(null),
            Math.max(0, remaining),
        );
        return () => window.clearTimeout(timer);
    }, [collectAllConfirmation]);

    const handleCollectAllInRegion = useCallback(async () => {
        if (
            !currentPoint
            || !currentRegion
            || !collectAllConfirmationKey
            || isRegionTypeComplete
        ) return;

        const now = Date.now();
        if (collectAllConfirmation?.key !== collectAllConfirmationKey) {
            setCollectAllConfirmation({ key: collectAllConfirmationKey, armedAt: now });
            return;
        }
        if (now - collectAllConfirmation.armedAt < COLLECT_ALL_CONFIRM_MIN_DELAY_MS) return;
        setCollectAllConfirmation(null);

        let regionMarkers = getLoadedRegionMarkers(currentRegion);
        if (regionMarkers.length === 0) {
            regionMarkers = await loadRegionMarkers(currentRegion);
            useMarkerStore.getState().bumpMarkerDataVersion();
        }

        const typeMarkerIds = resolveMarkerBulkTargets(
            currentPoint,
            { kind: 'region', id: currentRegion },
        ).allIds;
        if (typeMarkerIds.length === 0) return;

        commitPointProgress(`Collect ${typeMarkerIds.length} markers of type ${currentPoint.type}`, {
            collect: typeMarkerIds,
        });
    }, [
        collectAllConfirmation,
        collectAllConfirmationKey,
        currentPoint,
        currentRegion,
        isRegionTypeComplete,
    ]);

    const collectAllLabel = collectAllConfirming
        ? tUI('common.confirmAgain')
        : tUI('detail.tabs.collectAll');
    const detailTabs = useMemo<TabViewItem[]>(() => [
        {
            key: 'general',
            icon: <GeneralInfoIcon />,
            label: tUI('detail.tabs.general'),
        },
        {
            key: 'comments',
            icon: <CommentIcon />,
            label: tUI('detail.tabs.comments'),
        },
    ], [tUI]);
    const handleDetailTabChange = useCallback((key: string) => {
        if (key === 'comments') {
            openCommentsTab();
            return;
        }
        setActiveTab('general');
    }, [openCommentsTab]);

    return (
        <>
            {detailPhase !== 'hidden' && currentPoint && (
                <div
                    data-state={detailPhase === 'open' ? 'open' : 'closed'}
                    data-map-point-detail={inline ? undefined : 'floating'}
                    data-layer-destination-detail={suspended ? currentPoint.id : undefined}
                    aria-hidden={suspended || undefined}
                    inert={suspended || undefined}
                    data-font-region="detail"
                    data-drawer-drag-ignore="true"
                    className={classNames(
                        styles.detailContainer,
                        {
                            [styles.inline]: inline,
                        },
                        className,
                    )}
                    ref={setDetailRef}
                >
                    {/* Head */}
                    <div className={styles.detailHeader} ref={headerRef}>
                        <div className={styles.pointInfo}>
                            {CategoryIcon && (
                                <span className={styles.categoryIcon}>
                                    <CategoryIcon className={styles.icon} />
                                </span>
                            )}
                            <OverflowPopoverText
                                text={pointName}
                                className={styles.pointName}
                            />
                        </div>
                        <div className={styles.headerActions}>
                            <PillButton
                                onClick={(e) => {
                                    e.stopPropagation();
                                    useMarkerStore.getState().clearImageOpenRequest();
                                    setDetailOpen(false);
                                }}
                            >
                                {tUI('common.close')}
                            </PillButton>
                        </div>
                    </div>
                    <TabView
                        appearance="panel"
                        className={styles.detailTabs}
                        items={detailTabs}
                        activeKey={activeTab}
                        onChange={handleDetailTabChange}
                        quickAction={{
                            icon: <CollectAllIcon />,
                            label: collectAllLabel,
                            disabled: isRegionTypeComplete,
                            active: collectAllConfirming,
                            onClick: () => void handleCollectAllInRegion(),
                        }}
                        swipeTargetRef={inline ? contentRef : undefined}
                        ref={tabsRef}
                    />
                    {/* Content */}
                    <div className={styles.detailContent} ref={contentRef}>
                        <div className={styles.detailTabPanel} hidden={activeTab !== 'general'} ref={generalPanelRef}>
                            {/* Icon & Stats */}
                            <div className={styles.iconStatsContainer}>
                                <div
                                    className={classNames(styles.pointIcon, {
                                        [styles.collected]: isCollected,
                                    })}
                                    onClick={() => {
                                        if (isCollected) {
                                            commitPointProgress(`Uncollect ${currentPoint.id}`, {
                                                uncollect: [currentPoint.id],
                                            });
                                        } else {
                                            commitPointProgress(`Collect ${currentPoint.id}`, {
                                                collect: [currentPoint.id],
                                            });
                                        }
                                    }}
                                >
                                    {iconUrl && (
                                        <img
                                            decoding='async'
                                            key={currentPoint?.id ?? 'null'}
                                            src={iconUrl}
                                            alt={pointName}
                                        />
                                    )}
                                </div>
                                <div className={styles.pointStats}>
                                    <div className={styles.statsTxt}>
                                        {statItems.map((item) => (
                                            <div
                                                className={styles.statRow}
                                                key={item.label}
                                                style={{
                                                    transform: `translateY(${3 - item.index * 2}px)`,
                                                }}
                                            >
                                                <span className={styles.statLabel}>
                                                    {item.label}:{' '}
                                                </span>
                                                <div className={styles.statValue}>
                                                    <span
                                                        className={`user-value ${item.data.collected === item.data.total ? 'check' : ''}`}
                                                    >
                                                        {item.data.collected}
                                                    </span>
                                                    <span className='value-separator'>
                                                        /
                                                    </span>
                                                    <span className='total-value'>
                                                        {item.data.total}
                                                    </span>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                    <div className={styles.statsProg}>
                                        {statItems.map((item) => (
                                            <div
                                                key={`prog-${item.label}`}
                                                className={classNames(
                                                    styles.progBar,
                                                    {
                                                        [styles.check]:
                                                            item.data.collected ===
                                                            item.data.total,
                                                    },
                                                )}
                                                style={{
                                                    '--prog':
                                                        item.data.total > 0
                                                            ? item.data.collected / item.data.total
                                                            : 0,
                                                } as React.CSSProperties}
                                            ></div>
                                        ))}
                                    </div>
                                </div>
                            </div>
                            <Uploader point={currentPoint} pointName={pointName} active={!suspended && detailPhase === 'open' && activeTab === 'general'} />
                            {highlightComment && (
                                <>
                                    <div className={styles.detailDivider} data-label={tUI('detail.label.comments')}></div>
                                    <div
                                        className={styles.highlightCommentLink}
                                        role="button"
                                        tabIndex={0}
                                        onClick={openHighlightComment}
                                        onKeyDown={handleHighlightCommentKeyDown}
                                        aria-label={tUI('detail.tabs.comments')}
                                    >
                                        <CommentExcerpt comment={highlightComment} />
                                    </div>
                                </>
                            )}
                            {hasFullText && (
                                <>
                                    <div className={styles.detailDivider} data-label={tUI('detail.label.note')}></div>
                                    <div className={styles.detailAction} data-act="fullText">
                                        <a
                                            onClick={() => void handleOpenFullText()}
                                            role="button"
                                        >
                                            {tUI('detail.readFullText')}
                                        </a>
                                    </div>
                                </>
                            )}
                            <LayerPreview key={currentPoint.id} pointId={currentPoint.id}
                                subregionKey={currentPoint.subregId} regionKey={SUBREGION_TO_REGION_MAP[currentPoint.subregId]}
                                onOpen={onPreviewLayer} />
                            <div className={styles.detailDivider} data-label={tUI('detail.label.url')}></div>
                            <div className={styles.detailAction} data-act="share">
                                <PopoverTooltip
                                    content={tUI('common.copied')}
                                    placement="top"
                                    gap={4}
                                    visible={copiedPopupVisible}
                                    disabled={false}
                                >
                                    <a
                                        onClick={() => void copyPointShareUrl()}
                                        role="button"
                                    >
                                        {tUI('detail.share')}
                                    </a>
                                </PopoverTooltip>
                            </div>
                            {isImageUploadable && (
                                <PopoverTooltip
                                    content={collectionRatePopover}
                                    fontText={rateDescription}
                                    trigger="press"
                                    wrap
                                    placement="top"
                                    gap={4}
                                    disabled={!counts}
                                >
                                    <div
                                        className={classNames(styles.detailDivider, styles.collectionRateDivider)}
                                        data-label={tUI('detail.label.collectionRate')}
                                        data-loading={rateLoading ? 'true' : 'false'}
                                        aria-busy={rateLoading}
                                        style={{
                                            '--collection-rate': counts ? counts.marked / counts.eligible : 0,
                                        } as React.CSSProperties}
                                        aria-label={rateDescription || `${tUI('detail.label.collectionRate')} ${collectionRateText}`}
                                    >
                                        <span
                                            className={styles.collectionRateLine}
                                            aria-hidden="true"
                                        >
                                            <span className={styles.collectionRateProgress}>
                                                <span className={styles.collectionRateBar}></span>
                                                <span className={styles.collectionRateValue}>{collectionRateText}</span>
                                            </span>
                                        </span>
                                    </div>
                                </PopoverTooltip>
                            )}
                        </div>
                        <div
                            className={classNames(styles.detailTabPanel, styles.commentsTabPanel)}
                            hidden={activeTab !== 'comments'}
                            ref={commentsPanelRef}
                        >
                            {hasOpenedComments && (
                                <Comments
                                    key={currentPoint.id}
                                    point={currentPoint}
                                    pointName={pointName}
                                    active={!suspended && detailPhase === 'open' && activeTab === 'comments'}
                                />
                            )}
                        </div>
                    </div>
                </div>
            )}
        {/* Full-text modal — rendered as a portal, independent of detail visibility */}
        <Modal
            open={textModalOpen && !suspended}
            fontScope="background"
            fontRuns={[{ faces: ['h', 'r'], text: fullTextFontText }]}
            title={pointName}
            size="m"
            icon={CategoryIcon ? <CategoryIcon /> : undefined}
            onClose={() => setTextModalOpen(false)}
            iconScale={0.8}
        >
            <div className={styles.fullTextContent}>
                {isLoadingFullText ? null : fullTextDom}
            </div>
        </Modal>
        </>
    );
};

export default Detail;
