import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import AdaptiveLinearBlur from '@/component/effects/AdaptiveLinearBlur';
import { useHorizontalEdges } from '@/lib/dom/useScrollEdges';
import { useAppDocument } from '@/platform/pictureInPicture';
import Viewer from '@/component/viewer/viewer';
import { useTranslateUI } from '@/locale';
import {
    getUGCCommentAttachmentUrl,
    getUGCCommentById,
    invalidateUGCCommentCache,
    UGCClientError,
    type UGCComment,
    type UGCCommentNode,
} from '@/services/ugc/client';
import { flatList, hideComment, isVisible, patchTree } from './commentsTree';
import { replaceCommentVersion } from './commentContext';

import styles from './comments.module.scss';

export const CommentScreenshots = ({ comment, setComments }: {
    comment: UGCComment;
    setComments: Dispatch<SetStateAction<UGCCommentNode[]>>;
}) => {
    const tUI = useTranslateUI();
    const viewport = useRef<HTMLDivElement>(null);
    const track = useRef<HTMLDivElement>(null);
    const dial = useRef<HTMLDivElement>(null);
    const hideTimer = useRef<number | undefined>(undefined);
    const [scrolling, setScrolling] = useState(false);
    useEffect(() => () => window.clearTimeout(hideTimer.current), []);

    const measure = useCallback((element: HTMLElement) => {
        if (!dial.current || !track.current) return;
        const bounds = element.getBoundingClientRect();
        const ratios = Array.from(track.current.children, child => {
            const rect = child.getBoundingClientRect();
            const overlap = Math.min(rect.right, bounds.right) - Math.max(rect.left, bounds.left);
            return rect.width ? Math.max(0, overlap / rect.width) : 0;
        });
        const indicators = dial.current.querySelectorAll('button');
        ratios.forEach((ratio, index) => {
            // Ease the ends so a sliver of an image still reads as a dot.
            const progress = ratio * ratio * (3 - 2 * ratio);
            indicators[index]?.style.setProperty('--visible-fraction', String(progress));
        });
    }, []);
    const { left, right } = useHorizontalEdges({
        onMeasure: measure,
        targetRef: viewport, contentRef: track, ownerDocument: useAppDocument(),
    });
    const canScroll = left || right;
    const showDial = () => {
        // The first scroll can precede the frame that measures newly loaded images.
        if (!dial.current || (!scrolling && !viewport.current?.scrollLeft)) return;
        setScrolling(true);
        window.clearTimeout(hideTimer.current);
        hideTimer.current = window.setTimeout(() => setScrolling(false), 1000);
    };

    const recoveryStarted = useRef(false);
    const [revealed, setRevealed] = useState<string[]>([]);
    const [selectedId, setSelectedId] = useState<string>();
    const { id, markerId, snapshotId, attachments } = comment;
    if (!attachments?.length || !snapshotId) return null;

    const recover = async () => {
        if (recoveryStarted.current || !isVisible(comment.status)) return;
        recoveryStarted.current = true;
        let latest: UGCCommentNode | undefined;
        try {
            const context = await getUGCCommentById(markerId, id);
            latest = context.path.find(node => node.id === id);
        } catch (error) {
            if (!(error instanceof UGCClientError && error.status === 404)) return;
        }
        invalidateUGCCommentCache(markerId);
        setComments(items => {
            const displayed = flatList(items).find(node => node.id === id);
            if (displayed?.type !== 'comment' || displayed.snapshotId !== snapshotId) return items;
            if (latest?.type !== 'comment') return hideComment(items, id);
            if (latest.snapshotId === snapshotId) return items;
            const replacement = latest;
            return patchTree(items, id, current => replaceCommentVersion(current, replacement));
        });
    };
    const alt = tUI('detail.comments.screenshot');
    const reveal = tUI('detail.comments.revealScreenshot');
    const images = attachments.map(({ id: attachmentId, spoiler }) => ({
        id: attachmentId,
        url: getUGCCommentAttachmentUrl(id, snapshotId, attachmentId),
        spoiler,
        hidden: spoiler && !revealed.includes(attachmentId),
    }));
    const selected = images.find(image => image.id === selectedId);
    const revealImage = (attachmentId: string) => setRevealed(current => [...current, attachmentId]);
    const handleImageError = () => void recover();
    return (
        <div
            className={styles.screenshots}
            data-tab-swipe-ignore={canScroll || undefined}
            onClick={event => event.stopPropagation()}
            onKeyDown={event => {
                // The highlighted comment is itself a keyboard shortcut to the thread.
                if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
        >
            {attachments.length > 1 && (
                <div ref={dial} className={styles.galleryDial} data-scrolling={canScroll && scrolling}>
                    {attachments.map((item, index) => (
                        <button
                            key={item.id}
                            type="button"
                            aria-label={`${alt} ${index + 1} / ${attachments.length}`}
                            onClick={() => {
                                const area = viewport.current;
                                const image = track.current?.children[index];
                                if (!area || !image) return;
                                const target = image.getBoundingClientRect();
                                const bounds = area.getBoundingClientRect();
                                area.scrollBy({ left: target.left - bounds.left + (target.width - bounds.width) / 2 });
                            }}
                        />
                    ))}
                </div>
            )}
            <div ref={viewport} className={styles.galleryViewport} onScroll={showDial}>
                <div ref={track} className={styles.galleryTrack}>
                    {images.map(({ id: attachmentId, url, spoiler, hidden }, index) => (
                        <button
                            type="button"
                            key={attachmentId}
                            className={styles.screenshot}
                            aria-label={hidden ? reveal : alt}
                            aria-description={`${index + 1} / ${images.length}`}
                            aria-expanded={spoiler ? !hidden : undefined}
                            onClick={() => hidden ? revealImage(attachmentId) : setSelectedId(attachmentId)}
                        >
                            <img src={url} alt={hidden ? '' : alt} aria-hidden={hidden} draggable={false}
                                loading="lazy" onError={handleImageError} />
                            {hidden && <span>{reveal}</span>}
                        </button>
                    ))}
                </div>
            </div>
            {(['left', 'right'] as const).map(side => (side === 'left' ? left : right) && (
                <AdaptiveLinearBlur
                    key={side}
                    side={side}
                    targetRef={viewport}
                    strength={5}
                    surfaceColor="var(--detail-bg)"
                    className={styles[side === 'left' ? 'galleryLeft' : 'galleryRight']}
                />
            ))}
            {selected && (
                <Viewer
                    open
                    readOnly
                    imageUrl={selected.url}
                    images={images}
                    selectedImageId={selected.id}
                    onSelectedImageIdChange={setSelectedId}
                    cover={selected.hidden ? { label: reveal, onReveal: () => revealImage(selected.id) } : undefined}
                    onImageError={handleImageError}
                    alt={alt}
                    authorNickname={comment.author?.nickname}
                    authorPublicUid={comment.author?.publicUid}
                    createdAt={comment.createdAt}
                    onClose={() => setSelectedId(undefined)}
                />
            )}
        </div>
    );
};
