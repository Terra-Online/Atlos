import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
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

export const CommentScreenshotPreview = ({ file, comment }: { file?: File; comment: UGCComment | null }) => {
    const tUI = useTranslateUI();
    const [preview, setPreview] = useState<{ file: File; url: string }>();
    const [failedUrl, setFailedUrl] = useState<string>();

    useEffect(() => {
        if (!file) return;
        const url = URL.createObjectURL(file);
        setPreview({ file, url });
        return () => URL.revokeObjectURL(url);
    }, [file]);

    const src = file
        ? (preview?.file === file ? preview.url : undefined)
        : comment?.snapshotId && getUGCCommentAttachmentUrl(comment.id, comment.snapshotId);
    if (!src) return null;
    if (file && failedUrl === src) return <span className={styles.commentScreenshotFilename}>{file.name}</span>;
    return (
        <img
            className={styles.commentScreenshotThumb}
            src={src}
            onError={() => setFailedUrl(src)}
            alt={tUI('detail.comments.screenshot')}
        />
    );
};
