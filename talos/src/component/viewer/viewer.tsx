import { useOverlayLayer } from '@/lib/dom/useOverlayLayer';
import { useAppDocument } from '@/platform/pictureInPicture';
import { usePresence } from '@/lib/dom/usePresence';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDrag } from '@use-gesture/react';
import styles from '@/component/viewer/viewer.module.scss';
import PopoverTooltip from '@/component/popover/popover';
import { useLocale, useTranslateUI } from '@/locale';
import { formatAbsoluteTime, formatRelativeTime, parseTimestamp } from '@/lib/format/time';
import UpvoteIcon from '@/assets/images/UI/upvote.svg?react';
import FlagIcon from '@/assets/images/UI/flag.svg?react';
import ShareIcon from '@/assets/images/UI/share.svg?react';
import RecallIcon from '@/assets/images/UI/recall.svg?react';
import { useCarousel } from '@/component/carousel/useCarousel';
import type { UGCImage } from '@/services/ugc/client';
import ActionBar, { type ActionBarItem } from '@/component/actionBar/ActionBar';

type Slide = Pick<UGCImage, 'id' | 'url'> & Partial<Pick<UGCImage,
    'content' | 'author' | 'createdAt' | 'upvoteCount' | 'upvoted' | 'flagged'
>>;
const emptyImages: Slide[] = [];
const getImageKey = (image: Slide) => image.id;

const getViewerUpvoteCount = (image: Slide): number => (
    Number.isFinite(image.upvoteCount) ? Math.max(0, image.upvoteCount ?? 0) : 0
);

interface ViewerProps {
    open: boolean;
    imageUrl: string;
    images?: Slide[];
    readOnly?: boolean;
    cover?: { label: string; onReveal: () => void };
    onImageError?: () => void;
    selectedImageId?: string | null;
    alt: string;
    authorNickname?: string;
    authorPublicUid?: string;
    createdAt?: string;
    upvoteCount?: number;
    upvoted?: boolean;
    flagged?: boolean;
    canFlag?: boolean;
    canDelete?: boolean;
    ownerActionsOnly?: boolean;
    actionPending?: boolean;
    deleteConfirming?: boolean;
    shareCopied?: boolean;
    onToggleUpvote?: () => void;
    onToggleFlag?: () => void;
    onShare?: () => void;
    onDelete?: () => void;
    onDeleteBlur?: () => void;
    onSelectedImageIdChange?: (imageId: string) => void;
    canAppendUpload?: boolean;
    onRequestUpload?: () => void;
    uploading?: boolean;
    onClose: () => void;
}

const Viewer: React.FC<ViewerProps> = ({
    open,
    imageUrl,
    images,
    readOnly = false,
    cover,
    onImageError,
    selectedImageId,
    alt,
    authorNickname,
    authorPublicUid,
    createdAt,
    upvoteCount = 0,
    upvoted = false,
    flagged = false,
    canFlag = true,
    canDelete = false,
    ownerActionsOnly = false,
    actionPending = false,
    deleteConfirming = false,
    shareCopied = false,
    onToggleUpvote,
    onToggleFlag,
    onShare,
    onDelete,
    onDeleteBlur,
    onSelectedImageIdChange,
    canAppendUpload = false,
    onRequestUpload,
    uploading = false,
    onClose,
}) => {
    const ownerDocument = useAppDocument();
    const overlayRef = useRef<HTMLDivElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);

    const [loadedUrl, setLoadedUrl] = useState<string>();
    const [createdAtAgo, setCreatedAtAgo] = useState('');
    const tUI = useTranslateUI();
    const locale = useLocale();
    const { item: selectedImage, hasMultiple, previous, next } = useCarousel({
        items: images ?? emptyImages,
        selectedKey: selectedImageId,
        getKey: getImageKey,
        onSelectedKeyChange: onSelectedImageIdChange,
    });
    const currentImageUrl = selectedImage?.url ?? imageUrl;
    const imageLoaded = loadedUrl === currentImageUrl;
    const { phase } = usePresence({ open: open && Boolean(currentImageUrl), exitDuration: 300, ownerDocument });
    const currentAlt = selectedImage?.content || alt;
    const currentAuthorNickname = selectedImage?.author?.nickname ?? authorNickname;
    const currentAuthorPublicUid = selectedImage?.author?.publicUid ?? authorPublicUid;
    const currentCreatedAt = selectedImage?.createdAt ?? createdAt;
    const currentUpvoteCount = selectedImage ? getViewerUpvoteCount(selectedImage) : upvoteCount;
    const currentUpvoted = selectedImage ? Boolean(selectedImage.upvoted) : upvoted;
    const currentFlagged = selectedImage ? Boolean(selectedImage.flagged) : flagged;
    const createdAtDate = useMemo(() => parseTimestamp(currentCreatedAt), [currentCreatedAt]);
    const createdAtLabel = createdAtDate
        ? formatAbsoluteTime(createdAtDate, { locale, precision: 'dateTime' })
        : '';
    const refreshCreatedAtAgo = useCallback(() => {
        setCreatedAtAgo(createdAtDate
            ? formatRelativeTime(createdAtDate, { locale })
            : '');
    }, [createdAtDate, locale]);
    const flagLabel = currentFlagged ? tUI('detail.viewer.unflag') : tUI('detail.viewer.flag');
    const deleteLabel = deleteConfirming
        ? tUI('common.confirmAgain')
        : tUI('common.delete');
    const uploadLabel = tUI('detail.viewer.uploadAno');
    const viewerActionBar = useMemo<ActionBarItem[]>(() => (
        [{
            id: 'upload',
            label: uploadLabel,
            icon: <RecallIcon />,
            iconClassName: styles.viewerShortActionUploadIcon,
            disabled: !canAppendUpload,
            active: uploading,
            onClick: onRequestUpload,
        }]
    ), [canAppendUpload, onRequestUpload, uploadLabel, uploading]);

    const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        // The reveal button can disappear when switching away from a covered slide.
        if (cover) panelRef.current?.focus({ preventScroll: true });
        if (event.key === 'ArrowLeft') previous();
        else next();
    };

    const bindSwipe = useDrag(({ last, canceled, event, movement: [x], touches, cancel }) => {
        if (touches > 1) return cancel();
        if (!last || canceled || event.type.endsWith('cancel') || Math.abs(x) < 36) return;
        if (x < 0) next();
        else previous();
    }, {
        enabled: readOnly && hasMultiple,
        axis: 'x',
        filterTaps: true,
        pointer: { keys: false },
    });

    useEffect(() => {
        setCreatedAtAgo('');
    }, [currentCreatedAt]);

    const { isTop } = useOverlayLayer({ present: phase !== 'unmounted' && Boolean(currentImageUrl), ownerDocument, active: open, elementRef: overlayRef, focusRef: panelRef, modal: true, onDismiss: onClose });

    if (phase === 'unmounted' || !currentImageUrl || !ownerDocument) {
        return null;
    }

    const state = phase === 'open' ? 'open' : 'closed';

    return createPortal(
        <div
            ref={overlayRef}
            className={styles.viewerOverlay}
            data-state={state}
            onClick={() => { if (open && isTop()) onClose(); }}
            role="presentation"
        >
            <div
                ref={panelRef}
                tabIndex={-1}
                className={styles.viewerPanel}
                data-state={state}
                data-read-only={readOnly || undefined}
                onClick={(event) => event.stopPropagation()}
                role="dialog"
                aria-modal="true"
                aria-label={currentAlt}
                onKeyDown={hasMultiple ? handleKeyDown : undefined}
            >
                <div
                    {...bindSwipe()}
                    className={styles.viewerContent}
                    style={cover ? undefined : { '--bg': `url(${currentImageUrl})` } as React.CSSProperties}
                >
                    {!imageLoaded && <div className={styles.viewerSkeleton} aria-hidden="true" />}
                    {!readOnly && <ActionBar className={styles.viewerActionBar} items={viewerActionBar} />}
                    <img
                        key={currentImageUrl}
                        decoding="async"
                        src={currentImageUrl}
                        alt={cover ? '' : currentAlt}
                        aria-hidden={Boolean(cover)}
                        draggable={readOnly ? false : undefined}
                        className={styles.viewerImage}
                        data-loaded={imageLoaded ? 'true' : 'false'}
                        onLoad={() => setLoadedUrl(currentImageUrl)}
                        onError={onImageError}
                    />
                    {cover && (
                        <button
                            type="button"
                            className={styles.viewerReveal}
                            onClick={() => {
                                panelRef.current?.focus({ preventScroll: true });
                                cover.onReveal();
                            }}
                        >
                            {cover.label}
                        </button>
                    )}
                    {hasMultiple && (
                        <div className={styles.carouselLayer}>
                            <button
                                type="button"
                                className={styles.carouselArrow}
                                data-direction="previous"
                                aria-label="Previous image"
                                onClick={previous}
                            />
                            <button
                                type="button"
                                className={styles.carouselArrow}
                                data-direction="next"
                                aria-label="Next image"
                                onClick={next}
                            />
                        </div>
                    )}
                </div>
                <div className={styles.viewerMetaBar}>
                    <div className={styles.viewerAuthorBlock}>
                        <div className={styles.viewerMetaRow}>
                            <span className={styles.viewerMetaLabel}>{tUI('detail.viewer.author')}</span>
                            <span className={styles.viewerMetaDivider}>|</span>
                            <span className={styles.viewerAuthorName} title={readOnly ? currentAuthorNickname : undefined}>
                                {currentAuthorNickname || '--'}
                            </span>
                        </div>
                        <div className={styles.viewerMetaRow}>
                            <span className={styles.viewerMetaLabel}>OEM ID</span>
                            <span className={styles.viewerMetaDivider}>|</span>
                            <span className={styles.viewerAuthorId}>{currentAuthorPublicUid || '--'}</span>
                        </div>
                    </div>
                    {!readOnly && <div className={styles.viewerActions}>
                        {!ownerActionsOnly && (
                            <>
                                <PopoverTooltip content={tUI('detail.viewer.upvote')} placement="top" gap={4}>
                                    <button
                                        type="button"
                                        className={styles.viewerActionButton}
                                        data-active={currentUpvoted ? 'true' : 'false'}
                                        disabled={!onToggleUpvote}
                                        onClick={onToggleUpvote}
                                        aria-pressed={currentUpvoted}
                                        aria-label='Upvote'
                                    >
                                        <UpvoteIcon />
                                        <span className={styles.viewerUpvoteCount}>{currentUpvoteCount}</span>
                                    </button>
                                </PopoverTooltip>
                                <span className={styles.viewerActionDivider} aria-hidden="true"></span>
                            </>
                        )}
                        {!ownerActionsOnly && canFlag && (
                            <PopoverTooltip key={`flag:${currentFlagged ? 'on' : 'off'}`} content={flagLabel} placement="top" gap={4}>
                                <button
                                    type="button"
                                    className={styles.viewerActionButton}
                                    data-active={currentFlagged ? 'true' : 'false'}
                                    disabled={!onToggleFlag}
                                    onClick={onToggleFlag}
                                    aria-pressed={currentFlagged}
                                    aria-label='Flag'
                                >
                                    <FlagIcon />
                                </button>
                            </PopoverTooltip>
                        )}
                        {!ownerActionsOnly && (
                            <PopoverTooltip
                                content={shareCopied ? tUI('common.copied') : tUI('detail.viewer.share')}
                                placement="top"
                                gap={4}
                                visible={shareCopied ? true : undefined}
                            >
                                <button
                                    type="button"
                                    className={styles.viewerActionButton}
                                    disabled={!onShare}
                                    onClick={onShare}
                                    aria-label='Share'
                                >
                                    <ShareIcon />
                                </button>
                            </PopoverTooltip>
                        )}
                        {canDelete && (
                            <>
                                {!ownerActionsOnly && <span className={styles.viewerActionDivider} aria-hidden="true"></span>}
                                <PopoverTooltip
                                    key={`delete:${deleteConfirming ? 'confirm' : 'idle'}`}
                                    content={deleteLabel}
                                    placement="top"
                                    gap={4}
                                >
                                    <button
                                        type="button"
                                        className={styles.viewerActionButton}
                                        data-action="delete"
                                        data-confirming={deleteConfirming ? 'true' : 'false'}
                                        disabled={actionPending || !onDelete}
                                        onClick={onDelete}
                                        onBlur={onDeleteBlur}
                                        aria-label={deleteLabel}
                                    >
                                        <RecallIcon />
                                    </button>
                                </PopoverTooltip>
                            </>
                        )}
                    </div>}
                    <PopoverTooltip content={<span>{createdAtAgo}</span>} placement="top" disabled={!createdAtDate}>
                        <div
                            className={styles.viewerTime}
                            aria-label={`${tUI('detail.viewer.uploadedAt')} ${createdAtLabel || '--'}${createdAtAgo ? ` (${createdAtAgo})` : ''}`}
                            onPointerEnter={refreshCreatedAtAgo}
                            onFocus={refreshCreatedAtAgo}
                        >
                            <span className={styles.viewerTimeLabel}>{tUI('detail.viewer.uploadedAt')}</span><span className={styles.viewerTimeValue}>{createdAtLabel || '--'}</span>
                        </div>
                    </PopoverTooltip>
                </div>
            </div>
        </div>,
        ownerDocument.body,
    );
};

export default Viewer;
