import { useRef, type Dispatch, type SetStateAction } from 'react';
import { CommentSpoiler } from '@/component/shared/comments/CommentContent';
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

export const CommentScreenshot = ({ comment, setComments }: {
    comment: UGCComment;
    setComments: Dispatch<SetStateAction<UGCCommentNode[]>>;
}) => {
    const tUI = useTranslateUI();
    const recoveryStarted = useRef(false);
    const { id, markerId, snapshotId, attachment } = comment;
    if (!attachment || !snapshotId) return null;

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
    const image = (
        <img
            className={styles.commentScreenshot}
            src={getUGCCommentAttachmentUrl(id, snapshotId)}
            alt={tUI('detail.comments.screenshot')}
            loading="lazy"
            onError={() => void recover()}
            onLoad={() => { recoveryStarted.current = false; }}
        />
    );

    return attachment.spoiler ? (
        <CommentSpoiler
            key={snapshotId}
            className={styles.commentScreenshotSpoiler}
            revealLabel={tUI('detail.comments.revealScreenshot')}
            preview
        >
            {image}
        </CommentSpoiler>
    ) : image;
};
