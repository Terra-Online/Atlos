import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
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
    const { left, right } = useHorizontalEdges({
        targetRef: viewport, contentRef: track, ownerDocument: useAppDocument(),
    });
    const recoveryStarted = useRef(false);
    const [revealed, setRevealed] = useState<string[]>([]);
    const [selected, setSelected] = useState<string>();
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
    return (
        <div
            className={styles.screenshots}
            data-tab-swipe-ignore={left || right || undefined}
            onClick={event => event.stopPropagation()}
            onKeyDown={event => {
                // The highlighted comment is itself a keyboard shortcut to the thread.
                if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
        >
            <div ref={viewport} className={styles.galleryViewport}>
                <div ref={track} className={styles.galleryTrack}>
                    {attachments.map(({ id: attachmentId, spoiler }, index) => {
                        const hidden = spoiler && !revealed.includes(attachmentId);
                        const url = getUGCCommentAttachmentUrl(id, snapshotId, attachmentId);
                        return (
                            <button
                                type="button"
                                key={attachmentId}
                                className={styles.screenshot}
                                aria-label={hidden ? reveal : alt}
                                aria-description={`${index + 1} / ${attachments.length}`}
                                aria-expanded={spoiler ? !hidden : undefined}
                                onClick={() => {
                                    if (hidden) setRevealed(current => [...current, attachmentId]);
                                    else setSelected(url);
                                }}
                            >
                                {hidden ? reveal : <img src={url} alt={alt} loading="lazy" onError={() => void recover()} />}
                            </button>
                        );
                    })}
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
                    ownerActionsOnly
                    imageUrl={selected}
                    alt={alt}
                    authorNickname={comment.author?.nickname}
                    authorPublicUid={comment.author?.publicUid}
                    createdAt={comment.createdAt}
                    onClose={() => setSelected(undefined)}
                />
            )}
        </div>
    );
};
