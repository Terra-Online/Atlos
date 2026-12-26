import { useId, type ReactNode } from 'react';
import { usePresence } from '@/lib/dom/usePresence';
import { useLocale, useTranslateUI } from '@/locale';
import { formatIcuText } from '@/locale/messageFormat';
import { useAppDocument } from '@/platform/pictureInPicture';
import type { UGCCommentAuthor, UGCCommentNode } from '@/services/ugc/client';
import { flatList } from './commentsTree';
import styles from './comments.module.scss';

type AuthorProps = {
    author?: UGCCommentAuthor | null;
    rootUid?: string;
};

export function CommentAuthor({ author, rootUid }: AuthorProps) {
    const t = useTranslateUI();
    if (!author) return null;
    return (
        <>
            <bdi className={styles.commentAuthor} title={author.nickname}>{author.nickname}</bdi>
            {rootUid && rootUid === author.publicUid && (
                <span className={styles.badge} data-badge="op">{t('detail.comments.op')}</span>
            )}
            {(author.role === 'p' || author.role === 'a') && (
                <span className={styles.badge} data-badge={author.role}>
                    {t(author.role === 'p' ? 'detail.comments.pioneer' : 'detail.comments.admin')}
                </span>
            )}
        </>
    );
}

function ReplySummary({ replies, rootUid }: { replies: UGCCommentNode[]; rootUid?: string }) {
    const t = useTranslateUI();
    const locale = useLocale();
    // Count what expanding will reveal, skipping content-free connectors.
    const visible = flatList(replies).filter(node => node.type === 'comment');
    const first = visible.find(node => node.author)?.author;
    const others = visible.some(node => node.author && node.author.publicUid !== first?.publicUid);
    const label = formatIcuText({
        template: t('detail.comments.replySummary'),
        locale,
        values: { count: visible.length, authors: !first ? 'none' : others ? 'many' : 'one' },
    });
    return (
        <>
            <CommentAuthor author={first} rootUid={rootUid} />
            <span className={styles.replyCount}>{label}</span>
        </>
    );
}

type Props = {
    comment: UGCCommentNode;
    rootUid?: string;
    expanded: boolean;
    onToggle: (id: string) => void;
    onResize: () => void;
    children: () => ReactNode;
};

export function ThreadReplies({ comment, rootUid, expanded, onToggle, onResize, children }: Props) {
    const t = useTranslateUI();
    const id = useId();
    const ownerDocument = useAppDocument();
    const reduced = !expanded && ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const { present } = usePresence({
        open: expanded, animateOnOpen: false, retainOnExit: !reduced, exitDuration: 200, ownerDocument,
    });
    return (
        <>
            <button
                type="button"
                className={styles.threadToggle}
                aria-expanded={expanded}
                aria-controls={id}
                aria-label={t(expanded ? 'common.collapse' : 'common.expand')}
                aria-description={expanded && comment.type === 'comment' ? comment.author?.nickname : undefined}
                aria-describedby={expanded ? undefined : id + '-summary'}
                onClick={() => onToggle(comment.id)}
            >
                <span className={styles.junction} aria-hidden="true"><span /></span>
                {!expanded && (
                    <span className={styles.replySummary} id={id + '-summary'}>
                        <ReplySummary replies={comment.replies} rootUid={rootUid} />
                    </span>
                )}
            </button>
            <div
                id={id}
                className={styles.threadReplies}
                inert={!expanded}
                onTransitionEnd={event => {
                    if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows') onResize();
                }}
            >
                <div className={styles.replyTree}>
                    {(expanded || (present && !reduced)) && children()}
                </div>
            </div>
        </>
    );
}
