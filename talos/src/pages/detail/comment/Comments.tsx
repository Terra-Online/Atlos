import { usePresence } from '@/lib/dom/usePresence';
import { useOverlayLayer } from '@/lib/dom/useOverlayLayer';
import { useAppDocument } from '@/platform/pictureInPicture';
import { useFontRegion } from '@/locale/useFontRegion';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import classNames from 'classnames';
import AdaptiveLinearBlur from '@/component/effects/AdaptiveLinearBlur';
import styles from '@/pages/detail/comment/comments.module.scss';
import CommentPlaceholder from './CommentPlaceholder';
import { CommentScreenshots } from './CommentScreenshot';
import { CommentAuthor, ThreadReplies } from './ThreadReplies';
import { AttachmentList, AttachmentRow } from '@/component/shared/ugc/AttachmentRow';
import Checkbox from '@/component/shared/checkbox/Checkbox';
import { openOemAuthModal } from '@/component/shared/account/authEvents';
import { useAuthStore } from '@/store/auth';
import { useLocale, useTranslateUI } from '@/locale';
import { formatRelativeTime, parseTimestamp } from '@/lib/format/time';
import { docsLink, linkTpl } from '@/lib/i18n/docsLink';
import type { IMarkerData } from '@/data/marker';
import { clipboardImages, UPLOAD_ACCEPT, uploadErrorText, validateAttachments } from '@/services/ugc/imageUpload';
import {
    editUGCComment,
    getUGCCommentAttachmentUrl,
    submitUGCComment,
    toggleUGCCommentFlag,
    invalidateUGCCommentCache,
    UGCClientError,
    listUGCComments,
    type UGCComment,
    type UGCCommentAttachmentInput,
    type UGCCommentNode,
    type UGCCommentVoteValue,
} from '@/services/ugc/client';
import { FloatingActionBar, type ActionBarItem } from '@/component/actionBar/ActionBar';
import TranslateIcon from '@/assets/logos/translater.svg?react';
import LikeIcon from '@/assets/images/UI/like.svg?react';
import FlagIcon from '@/assets/images/UI/flag.svg?react';
import RecallIcon from '@/assets/images/UI/recall.svg?react';
import CommentComposer from '@/component/shared/comments/CommentComposer';
import EmojiIcon from '@/assets/logos/emoji.svg?react';
import ImageIcon from '@/assets/logos/images.svg?react';
import ReplyIcon from '@/assets/logos/reply.svg?react';
import EditIcon from '@/assets/images/UI/edit.svg?react';
import ShareIcon from '@/assets/images/UI/share.svg?react';
import { usePointShareLink } from '@/pages/share/usePointShareLink';
import { useCommentLink } from '@/pages/detail/comment/useCommentLink';
import { getCommentLength } from '@/component/shared/comments/commentMarkdown';

import {
    isReviewing,
    isVisible,
    makePending,
    patchTree,
    threadAuthorUid,
    voteDelta,
} from '@/pages/detail/comment/commentsTree';
import {
    getCommentSubmissionSnapshot,
    mergeCommentSubmissions,
    removeCommentSubmission,
    restoreCommentSubmission,
    submitCommentOptimistic,
    subscribeCommentSubmissions,
    syncCommentSubmissions,
} from '@/pages/detail/comment/commentSubmissionStore';
import {
    avatarIndex,
    commentText,
    isTransShown,
    statusLabel,
    transNote,
} from '@/pages/detail/comment/commentsUtils';
import { useVoteSync } from '@/pages/detail/comment/useActionSync';
import { useInputLayout } from '@/pages/detail/comment/useInputLayout';
import { useDeleteComment } from '@/pages/detail/comment/useDeleteComment';
import { useReportSync } from '@/component/ugc/useReportSync';
import { useReplyQuote } from '@/pages/detail/comment/useReplyQuote';
import { useTrans } from '@/pages/detail/comment/useTrans';
import { useAutoTrans } from '@/pages/detail/comment/useAutoTrans';
import { CommentContent } from '@/component/shared/comments/CommentContent';
import type { CommentEditorHandle } from '@/component/shared/comments/commentEditor';
import { COMMENT_EMOJI_IDS, commentEmojiToken, getCommentEmojiUrl } from '@/component/shared/comments/emojiData';

type Props = {
    point: IMarkerData;
    pointName: string;
    active?: boolean;
};

const COMMENT_MAX_LENGTH = 500;
const MAX_DISPLAY_DEPTH = 2;
const COMMENT_TOGGLE_SYNC_DELAY_MS = 300;
const COMMENT_REPLY_QUOTE_TRANSITION_MS = 180;
const DELETE_CONFIRM_MIN_DELAY_MS = 1_000;
const DELETE_CONFIRM_EXPIRE_MS = 5_000;
const COMMENT_EMOJI_HOVER_DELAY_MS = 200;
const COMMENT_EMOJI_CLOSE_DELAY_MS = 120;
const COMMENT_EMOJI_ANIMATION_MS = 180;

const CommentAvatar = memo(({ comment }: { comment: UGCComment }) => (
    <span className={styles.commentAvatar} data-avt={avatarIndex(comment)} aria-hidden="true"></span>
));

type CommentExcerptProps = {
    comment: UGCComment;
    rootUid?: string;
    setComments: React.Dispatch<React.SetStateAction<UGCCommentNode[]>>;
    displayDepth?: number;
    actions?: React.ReactNode;
    bubbleRef?: React.RefObject<HTMLElement | null>;
    highlighted?: boolean;
};

export const CommentExcerpt = memo(({
    comment,
    rootUid,
    setComments,
    displayDepth = 0,
    actions,
    bubbleRef,
    highlighted,
}: CommentExcerptProps) => {
    const tUI = useTranslateUI();
    const locale = useLocale();
    const createdAt = useMemo(() => parseTimestamp(comment.createdAt), [comment.createdAt]);
    const timeLabel = createdAt
        ? formatRelativeTime(createdAt, { locale })
        : '';
    const status = statusLabel(comment, timeLabel, tUI);
    const authorName = comment.author?.nickname;
    const note = transNote(comment, tUI);
    const fontRef = useFontRegion([
        { faces: ['b', 'db'], text: '' },
        { faces: ['r', 'h'], text: `${authorName || ''}${commentText(comment)}` },
        { faces: ['r'], text: note || '', localized: 'ui' },
    ], { scope: 'background' });
    const setBubble = useCallback((element: HTMLElement | null) => {
        if (bubbleRef) bubbleRef.current = element;
        fontRef(element);
    }, [bubbleRef, fontRef]);

    return (
        <div
            data-comment-id={comment.id}
            data-highlighted={highlighted ? 'true' : undefined}
            className={styles.commentNode}
            style={{ '--comment-display-depth': displayDepth } as React.CSSProperties}
        >
            <article
                ref={setBubble}
                className={styles.commentBubble}
            >
                {actions}
                <div
                    className={classNames(styles.commentMeta, {
                        [styles.reviewing]: isReviewing(comment.status),
                    })}
                    data-status={status}
                >
                    <CommentAvatar comment={comment} />
                    <CommentAuthor author={comment.author} rootUid={rootUid} />
                </div>
                <p
                    className={styles.commentBody}
                    data-translation-note={note || undefined}
                    data-translation-status={comment.translationStatus || undefined}
                >
                    <CommentContent content={commentText(comment)} />
                </p>
                {Boolean(comment.attachments?.length) && comment.snapshotId && (
                    <CommentScreenshots
                        key={comment.snapshotId}
                        comment={comment}
                        setComments={setComments}
                    />
                )}
            </article>
        </div>
    );
});

type CommentItemProps = {
    point: IMarkerData;
    setComments: CommentExcerptProps['setComments'];
    highlighted: boolean;
    comment: UGCComment;
    rootUid?: string;
    displayDepth: number;
    isOwn: boolean;
    canEditOthers: boolean;
    canInteract: boolean;
    actionPending: boolean;
    deleteConfirming: boolean;
    onVote: (comment: UGCComment, value: 1 | -1) => void;
    onFlag: (comment: UGCComment) => void;
    onEdit: (comment: UGCComment) => void;
    onDelete: (comment: UGCComment) => void;
    onTranslate: (comment: UGCComment) => void;
    onReply: (comment: UGCComment) => void;
    onToolbarDismiss: () => void;
};

const CommentItem = memo(({
    point,
    setComments,
    highlighted,
    comment,
    rootUid,
    displayDepth,
    isOwn,
    canEditOthers,
    canInteract,
    actionPending,
    deleteConfirming,
    onVote,
    onFlag,
    onEdit,
    onDelete,
    onTranslate,
    onReply,
    onToolbarDismiss,
}: CommentItemProps) => {
    const tUI = useTranslateUI();
    const bubbleRef = useRef<HTMLElement>(null);
    const canModerate = isVisible(comment.status);
    const canEdit = Boolean(comment.snapshotId) && (comment.status === 'active' || comment.status === 'flagged');
    const translationVisible = isTransShown(comment);
    const { copyPointShareUrl, copiedPopupVisible } = usePointShareLink(point, { content: { kind: 'comment', id: comment.id } });
    const actions = useMemo<ActionBarItem[]>(() => {
        const items: ActionBarItem[] = [
            {
                id: 'translate',
                label: translationVisible ? tUI('detail.comments.showOriginal') : tUI('detail.comments.translate'),
                icon: <TranslateIcon />,
                active: translationVisible,
                disabled: !canInteract || !canModerate || actionPending,
                onClick: () => onTranslate(comment),
            },
            {
                id: 'upvote',
                label: tUI('detail.comments.upvote'),
                icon: <LikeIcon />,
                active: comment.viewerVote === 1,
                disabled: !canInteract || !canModerate || actionPending,
                onClick: () => onVote(comment, 1),
            },
            {
                id: 'downvote',
                label: tUI('detail.comments.downvote'),
                icon: <LikeIcon />,
                active: comment.viewerVote === -1,
                disabled: !canInteract || !canModerate || actionPending,
                onClick: () => onVote(comment, -1),
            },
        ];

        if (!isOwn) {
            items.push({
                id: 'flag',
                label: comment.flagged ? tUI('detail.viewer.unflag') : tUI('detail.viewer.flag'),
                icon: <FlagIcon />,
                active: Boolean(comment.flagged),
                disabled: !canInteract || !canModerate || actionPending,
                tooltipKey: `flag:${comment.flagged ? 'on' : 'off'}:${comment.id}`,
                onClick: () => onFlag(comment),
            });
        }

        if (isOwn || canEditOthers) {
            items.push({
                id: 'edit',
                label: tUI('detail.comments.edit'),
                icon: <EditIcon />,
                disabled: !canInteract || !canEdit || actionPending,
                onClick: () => onEdit(comment),
            });
        }

        if (isOwn) {
            items.push({
                id: 'delete',
                label: tUI(deleteConfirming
                    ? 'common.confirmAgain'
                    : 'common.delete'),
                icon: <RecallIcon />,
                confirming: deleteConfirming,
                tooltipKey: `delete:${deleteConfirming ? 'confirm' : 'idle'}:${comment.id}`,
                disabled: !canInteract || actionPending,
                onClick: () => onDelete(comment),
            });
        }

        items.push({
            id: 'reply',
            label: tUI('detail.comments.reply'),
            icon: <ReplyIcon />,
            disabled: !canInteract || !canModerate || actionPending,
            onClick: () => onReply(comment),
        });

        items.push({
            id: 'share',
            label: copiedPopupVisible ? tUI('common.copied') : tUI('detail.comments.copyLink'),
            icon: <ShareIcon />,
            tooltipVisible: copiedPopupVisible ? true : undefined,
            disabled: !canInteract || !canModerate || comment.id.startsWith('local-comment:'),
            onClick: () => void copyPointShareUrl(),
        });

        return items;
    }, [
        copiedPopupVisible,
        copyPointShareUrl,
        actionPending,
        canInteract,
        canEdit,
        canModerate,
        canEditOthers,
        comment,
        isOwn,
        deleteConfirming,
        onFlag,
        onEdit,
        onDelete,
        onReply,
        onTranslate,
        onVote,
        tUI,
        translationVisible,
    ]);

    return (
        <CommentExcerpt
            highlighted={highlighted}
            setComments={setComments}
            comment={comment}
            rootUid={rootUid}
            displayDepth={displayDepth}
            bubbleRef={bubbleRef}
            actions={(
                <FloatingActionBar
                    className={styles.commentActions}
                    targetRef={bubbleRef}
                    items={actions}
                    ariaLabel={tUI('detail.comments.actions')}
                    onDismiss={onToolbarDismiss}
                />
            )}
        />
    );
});

const CommentsPanel = ({ point, pointName, active = true }: Props) => {
    const ownerDocument = useAppDocument();
    const tUI = useTranslateUI();
    const locale = useLocale();
    const user = useAuthStore((state) => state.sessionUser);
    const accountVersion = useAuthStore((state) => state.sessionVersion);
    const userUid = user?.uid;
    const ownerVersion = useAuthStore((state) => state.sessionOwnerVersion);
    const isAuthenticated = Boolean(user);
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
    const toggleThread = useCallback((id: string) => {
        setCollapsed(current => {
            const next = new Set(current);
            if (!next.delete(id)) next.add(id);
            return next;
        });
    }, []);
    const [comments, setComments] = useState<UGCCommentNode[]>([]);
    const [loading, setLoading] = useState(true);
    const [inputValue, setInputValue] = useState('');
    const [editTarget, setEditTarget] = useState<UGCComment | null>(null);
    const [attachments, setAttachments] = useState<UGCCommentAttachmentInput[]>([]);
    const [savingAttachment, setSavingAttachment] = useState(false);
    const lastUpload = useRef<{ draft: string; clientRequestId: string } | null>(null);
    const attachmentInputRef = useRef<HTMLInputElement>(null);
    const [deleteConfirmation, setDeleteConfirmation] = useState<{
        key: string;
        armedAt: number;
    } | null>(null);
    const [actionPendingIds, setActionPendingIds] = useState<Set<string>>(() => new Set());
    const [error, setError] = useState('');
    const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
    const { present: emojiPickerMounted, visible: emojiPickerVisible } = usePresence({ open: emojiPickerOpen, exitDuration: COMMENT_EMOJI_ANIMATION_MS, ownerDocument });
    const clearDeleteConfirmation = useCallback(() => setDeleteConfirmation(null), []);
    const inputRef = useRef<CommentEditorHandle | null>(null);
    const inputSurfaceRef = useRef<HTMLDivElement | null>(null);
    const inputBarRef = useRef<HTMLDivElement | null>(null);
    const emojiPickerRef = useRef<HTMLDivElement | null>(null);
    const emojiLayerRef = useRef<HTMLDivElement | null>(null);
    const emojiOpenTimerRef = useRef<number | null>(null);
    const emojiCloseTimerRef = useRef<number | null>(null);
    const commentsPanelRef = useRef<HTMLElement | null>(null);
    const commentListRef = useRef<HTMLDivElement | null>(null);
    const handledSubmissionErrorRef = useRef(0);
    const submissionSnapshot = useSyncExternalStore(
        subscribeCommentSubmissions,
        () => getCommentSubmissionSnapshot(point.id),
        () => getCommentSubmissionSnapshot(''),
    );
    const {
        target: replyTarget,
        setTarget: setReplyTarget,
        clear: clearReply,
        rendered: renderedReply,
        setRendered: setRenderedReply,
        visible: replyVisible,
    } = useReplyQuote(COMMENT_REPLY_QUOTE_TRANSITION_MS);
    const loadFailedText = tUI('detail.comments.loadFailed');
    const loadFailedTextRef = useRef(loadFailedText);
    loadFailedTextRef.current = loadFailedText;

    const clearEmojiTimers = useCallback(() => {
        if (emojiOpenTimerRef.current !== null) {
            window.clearTimeout(emojiOpenTimerRef.current);
            emojiOpenTimerRef.current = null;
        }
        if (emojiCloseTimerRef.current !== null) {
            window.clearTimeout(emojiCloseTimerRef.current);
            emojiCloseTimerRef.current = null;
        }
    }, []);

    const closeEmojiPicker = useCallback(() => {
        clearEmojiTimers();
        setEmojiPickerOpen(false);
    }, [clearEmojiTimers]);

    useOverlayLayer({ present: emojiPickerMounted, active: emojiPickerOpen, ownerDocument, elementRef: emojiLayerRef, triggerRef: emojiPickerRef, closeOnOutside: true, onDismiss: closeEmojiPicker });

    const openEmojiPicker = useCallback((immediate = false) => {
        clearEmojiTimers();
        if (immediate) {
            setEmojiPickerOpen(true);
            return;
        }
        emojiOpenTimerRef.current = window.setTimeout(() => {
            emojiOpenTimerRef.current = null;
            setEmojiPickerOpen(true);
        }, COMMENT_EMOJI_HOVER_DELAY_MS);
    }, [clearEmojiTimers]);

    const scheduleEmojiClose = useCallback(() => {
        if (emojiOpenTimerRef.current !== null) {
            window.clearTimeout(emojiOpenTimerRef.current);
            emojiOpenTimerRef.current = null;
        }
        if (emojiCloseTimerRef.current !== null) window.clearTimeout(emojiCloseTimerRef.current);
        emojiCloseTimerRef.current = window.setTimeout(() => {
            emojiCloseTimerRef.current = null;
            closeEmojiPicker();
        }, COMMENT_EMOJI_CLOSE_DELAY_MS);
    }, [closeEmojiPicker]);

    const setCommentActionPending = useCallback((commentId: string, pending: boolean) => {
        setActionPendingIds((current) => {
            const next = new Set(current);
            if (pending) {
                next.add(commentId);
            } else {
                next.delete(commentId);
            }
            return next;
        });
    }, []);

    const patchComment = useCallback((commentId: string, patch: (comment: UGCComment) => UGCComment) => {
        setComments((current) => patchTree(current, commentId, patch));
    }, []);

    const requireAuth = useCallback(() => {
        if (isAuthenticated) return true;
        openOemAuthModal('login');
        return false;
    }, [isAuthenticated]);

    // Each mounted point/session lifetime has its own token, including A → B → A.
    const editScopeRef = useRef<object | null>(null);
    useEffect(() => {
        editScopeRef.current = {};
        return () => { editScopeRef.current = null; };
    }, [point.id, ownerVersion]);

    const { start: syncVote, clear: clearVote } = useVoteSync(COMMENT_TOGGLE_SYNC_DELAY_MS, patchComment);
    const { start: syncFlag, clear: clearFlag } = useReportSync({
        scope: `${point.id}:${accountVersion}`,
        delay: COMMENT_TOGGLE_SYNC_DELAY_MS,
        send: (target, desired) => toggleUGCCommentFlag(target.id, desired),
        apply: (target, patch) => patchComment(target.id, (item) => ({
            ...item,
            ...patch,
            status: isVisible(item.status) ? patch.status ?? item.status : item.status,
        })),
        rollback: (target, original) => patchComment(target.id, (item) => ({
            ...item,
            flagged: original.flagged,
            status: isVisible(item.status) ? original.status : item.status,
        })),
    });
    const clearSync = useCallback((commentIds: Set<string>) => {
        clearVote(commentIds);
        clearFlag(commentIds);
    }, [clearFlag, clearVote]);
    const commentsWithSubmissions = useMemo(() => (
        mergeCommentSubmissions(comments, {
            ...submissionSnapshot,
            comments: submissionSnapshot.comments.filter((comment) => Boolean(userUid) && comment.author?.publicUid === userUid),
        })
    ), [comments, submissionSnapshot, userUid]);
    const submittingCommentIds = useMemo(() => (
        new Set(submissionSnapshot.submittingIds)
    ), [submissionSnapshot]);
    const { blurVisible, updateBlur } = useInputLayout({
        comments: commentsWithSubmissions,
        error,
        inputValue,
        loading,
        rendered: renderedReply,
        visible: replyVisible,
        inputBarRef,
        listRef: commentListRef,
        panelRef: commentsPanelRef,
    });
    useEffect(updateBlur, [collapsed, updateBlur]);
    const handleTranslate = useTrans({
        locale,
        comments,
        busyIds: actionPendingIds,
        isAuthenticated,
        patch: patchComment,
        scopeKey: point.id,
        setBusy: setCommentActionPending,
        setComments,
        setReply: setReplyTarget,
        setRendered: setRenderedReply,
    });
    const deleteComment = useDeleteComment({
        markerId: point.id,
        comments,
        busyIds: actionPendingIds,
        replyTarget,
        requireAuth,
        setBusy: setCommentActionPending,
        setComments,
        setReply: setReplyTarget,
        clearSync,
    });
    useAutoTrans({
        comments,
        locale,
        scopeKey: point.id,
        setComments,
    });

    const hasComments = commentsWithSubmissions.length > 0;
    const inputDisabled = !active || savingAttachment;
    const canChangeAttachment = !editTarget || Boolean(userUid && editTarget.author?.publicUid === userUid);
    const canEditOthers = user?.role === 'a' || user?.role === 'r';

    useEffect(() => {
        let disposed = false;
        setLoading(true);
        setError('');
        setComments([]);

        void listUGCComments(point.id)
            .then((nextComments) => {
                if (!disposed) {
                    syncCommentSubmissions(point.id, nextComments);
                    setComments(nextComments);
                }
            })
            .catch(() => {
                if (!disposed) {
                    setComments([]);
                    setError(loadFailedTextRef.current);
                }
            })
            .finally(() => {
                if (!disposed) setLoading(false);
            });

        return () => {
            disposed = true;
        };
    }, [point.id, accountVersion]);

    useEffect(() => {
        clearReply();
        setRenderedReply(null);
        setEditTarget(null);
        setInputValue('');
        setError('');
        setActionPendingIds(new Set());
        setDeleteConfirmation(null);
        closeEmojiPicker();
    }, [ownerVersion, clearReply, closeEmojiPicker, point.id, setRenderedReply]);

    useEffect(() => () => clearEmojiTimers(), [clearEmojiTimers]);

    useEffect(() => {
        if (!deleteConfirmation) return undefined;
        const remaining = DELETE_CONFIRM_EXPIRE_MS - (Date.now() - deleteConfirmation.armedAt);
        const timer = window.setTimeout(
            () => setDeleteConfirmation(null),
            Math.max(0, remaining),
        );
        return () => window.clearTimeout(timer);
    }, [deleteConfirmation]);

    useEffect(() => {
        const lastError = submissionSnapshot.lastError;
        if (!lastError || lastError.ownerUid !== userUid || lastError.id === handledSubmissionErrorRef.current) return;

        handledSubmissionErrorRef.current = lastError.id;
        setError(tUI('detail.comments.submitFailed'));
    }, [submissionSnapshot.lastError, tUI, userUid]);

    const handleReply = useCallback((comment: UGCComment) => {
        if (collapsed.has(comment.id)) toggleThread(comment.id);
        setEditTarget(null);
        setInputValue('');
        setAttachments([]);
        setReplyTarget(comment);
        window.requestAnimationFrame(() => {
            inputRef.current?.focus();
        });
    }, [collapsed, setReplyTarget, toggleThread]);

    const handleEdit = useCallback((comment: UGCComment) => {
        if (!comment.snapshotId || (comment.status !== 'active' && comment.status !== 'flagged')) return;
        clearReply();
        // Keep the displayed immutable version as the baseline for this editor session.
        setEditTarget({ ...comment });
        setInputValue(comment.content);
        setAttachments(userUid && comment.author?.publicUid === userUid ? comment.attachments ?? [] : []);
        window.requestAnimationFrame(() => {
            inputRef.current?.focusEnd();
        });
    }, [clearReply, userUid]);

    const addAttachments = (files: File[]) => {
        if (!files.length || inputDisabled || !canChangeAttachment || !requireAuth()) return;
        try {
            validateAttachments(attachments.map(item => 'file' in item ? item.file.size : item.sourceSizeBytes), files);
            setAttachments([...attachments, ...files.map(file => ({ key: crypto.randomUUID(), file, spoiler: false }))]);
            setError('');
        } catch (failure) {
            setError(uploadErrorText(failure, tUI));
        }
    };

    const handleEmojiSelect = useCallback((id: string) => {
        if (inputDisabled) return;
        inputRef.current?.insertEmoji(id);
    }, [inputDisabled]);

    const executeDelete = useCallback((comment: UGCComment) => {
        if (editTarget?.id === comment.id) {
            setEditTarget(null);
            setInputValue('');
            setAttachments([]);
        }
        deleteComment(comment);
    }, [editTarget, deleteComment]);

    const handleDelete = useCallback((comment: UGCComment) => {
        const key = comment.id;
        const now = Date.now();
        if (deleteConfirmation?.key !== key) {
            setDeleteConfirmation({ key, armedAt: now });
            return;
        }
        if (now - deleteConfirmation.armedAt < DELETE_CONFIRM_MIN_DELAY_MS) return;

        setDeleteConfirmation(null);
        executeDelete(comment);
    }, [executeDelete, deleteConfirmation]);

    const handleSubmit = useCallback(async () => {
        if (inputDisabled) return;
        // Lexical can commit visible text before React echoes onChange into inputValue.
        const source = inputRef.current?.getValue() ?? inputValue;
        const content = source.trim();
        if (!content || getCommentLength(source) > COMMENT_MAX_LENGTH) return;
        if (!requireAuth()) return;

        setError('');
        const scope = editScopeRef.current;
        const current = () => {
            const session = useAuthStore.getState();
            return scope !== null
                && editScopeRef.current === scope
                && session.sessionOwnerVersion === ownerVersion
                && session.sessionUser?.uid === userUid;
        };
        if (!current()) return;
        const upload = () => {
            const draft = JSON.stringify([content, replyTarget?.id, editTarget?.snapshotId,
                attachments.map(item => ['file' in item ? item.key : item.id, item.spoiler])]);
            if (lastUpload.current?.draft !== draft) {
                lastUpload.current = { draft, clientRequestId: crypto.randomUUID() };
            }
            return { attachments, clientRequestId: lastUpload.current.clientRequestId };
        };
        if (editTarget) {
            if (!editTarget.snapshotId) return;
            const original = editTarget.attachments ?? [];
            const attachmentChanged = canChangeAttachment && (
                attachments.length !== original.length || attachments.some((item, index) =>
                    'file' in item || original[index].id !== item.id || original[index].spoiler !== item.spoiler)
            );
            if (attachmentChanged) setSavingAttachment(true);

            const previousComments = comments;
            const pendingComment: UGCComment = {
                ...editTarget,
                content,
                translatedContent: undefined,
                translationSourceLanguage: undefined,
                translationTargetLanguage: undefined,
                translationHidden: undefined,
                translationStatus: undefined,
                // A local draft has no server version until the append commits.
                snapshotId: undefined,
                status: 'pending_openai',
            };
            const previousSubmission = removeCommentSubmission(
                point.id,
                editTarget.id,
            );
            restoreCommentSubmission(point.id, pendingComment);
            patchComment(editTarget.id, (current) => ({
                ...pendingComment,
                replies: current.replies,
                replyCount: current.replyCount,
                score: current.score,
                viewerVote: current.viewerVote,
            }));
            setCommentActionPending(editTarget.id, true);
            setEditTarget(null);
            setInputValue('');
            setAttachments([]);
            try {
                const submission = attachmentChanged
                    ? await editUGCComment(editTarget.id, content, editTarget.snapshotId, upload())
                    : await editUGCComment(editTarget.id, content, editTarget.snapshotId);
                if (!current()) return;
                removeCommentSubmission(point.id, editTarget.id);
                const committed = {
                    ...pendingComment,
                    snapshotId: submission.snapshotId,
                    attachments: submission.attachments,
                    status: submission.status,
                };
                restoreCommentSubmission(point.id, committed);
                patchComment(editTarget.id, (current) => ({
                    ...current,
                    ...committed,
                    replies: current.replies,
                    replyCount: current.replyCount,
                    score: current.score,
                    viewerVote: current.viewerVote,
                }));
            } catch (error) {
                if (!current()) return;
                removeCommentSubmission(point.id, editTarget.id);
                if (previousSubmission) {
                    restoreCommentSubmission(point.id, previousSubmission);
                }
                setComments(previousComments);
                if (error instanceof UGCClientError && error.status === 409) {
                    // A conflict ends this edit session. Reopening captures a new baseline;
                    // never replay this draft over a version the author has not seen.
                    setEditTarget(null);
                    setInputValue('');
                    removeCommentSubmission(point.id, editTarget.id);
                    invalidateUGCCommentCache(point.id);
                    setError(tUI('detail.comments.editConflict'));
                    try {
                        const refreshed = await listUGCComments(point.id);
                        if (!current()) return;
                        syncCommentSubmissions(point.id, refreshed);
                        setComments(refreshed);
                    } catch {
                        if (!current()) return;
                        setError(tUI('detail.comments.editConflictRefreshFailed'));
                    }
                } else {
                    setEditTarget(editTarget);
                    setInputValue(content);
                    setAttachments(attachments);
                    setError(attachmentChanged ? uploadErrorText(error, tUI) : tUI('detail.comments.editFailed'));
                }
            } finally {
                if (current()) setCommentActionPending(editTarget.id, false);
                if (attachmentChanged && editScopeRef.current === scope) setSavingAttachment(false);
            }
            return;
        }

        if (attachments.length) {
            setSavingAttachment(true);
            try {
                const submission = await submitUGCComment(point, content, replyTarget?.id, upload());
                if (!current()) return;
                lastUpload.current = null;
                restoreCommentSubmission(point.id, makePending(point, content, submission, user));
                setAttachments([]);
            } catch (error) {
                if (current()) setError(uploadErrorText(error, tUI));
                return;
            } finally {
                if (editScopeRef.current === scope) setSavingAttachment(false);
            }
        } else {
            submitCommentOptimistic(point, content, replyTarget, user);
        }
        setInputValue('');
        clearReply();
    }, [
        attachments,
        canChangeAttachment,
        clearReply,
        comments,
        editTarget,
        inputDisabled,
        inputValue,
        ownerVersion,
        patchComment,
        point,
        replyTarget,
        requireAuth,
        setCommentActionPending,
        tUI,
        user,
        userUid,
    ]);

    const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
        if (
            event.key === 'Backspace'
            && !event.nativeEvent.isComposing
            && inputValue.length === 0
            && (replyTarget || editTarget)
        ) {
            event.preventDefault();
            if (editTarget) {
                setEditTarget(null);
                setAttachments([]);
            } else {
                clearReply();
            }
        }
    }, [clearReply, editTarget, inputValue.length, replyTarget]);

    const handleVote = useCallback((comment: UGCComment, value: 1 | -1) => {
        if (!requireAuth()) return;
        const nextVote: UGCCommentVoteValue = comment.viewerVote === value ? 0 : value;
        const previousVote = comment.viewerVote ?? 0;
        patchComment(comment.id, (item) => ({
            ...item,
            viewerVote: nextVote,
            score: item.score + voteDelta(previousVote, nextVote),
        }));
        syncVote(comment.id, previousVote, nextVote);
    }, [patchComment, requireAuth, syncVote]);

    const handleFlag = useCallback((comment: UGCComment) => {
        if (!requireAuth()) return;
        const nextFlagged = !comment.flagged;
        patchComment(comment.id, (item) => ({
            ...item,
            flagged: nextFlagged,
            status: nextFlagged ? 'flagged' : item.status === 'flagged' ? 'active' : item.status,
        }));
        syncFlag({ id: comment.id }, { flagged: Boolean(comment.flagged), status: comment.status }, nextFlagged);
    }, [patchComment, requireAuth, syncFlag]);

    const ruleUrl = useMemo(() => docsLink(locale, 'communityGuidelines'), [locale]);
    const footerText = hasComments
        ? linkTpl(tUI('detail.comments.ruleOnly'), ruleUrl)
        : linkTpl(tUI('detail.comments.emptyWithRule'), ruleUrl);
    const revealAncestors = useCallback((ids: string[]) => {
        setCollapsed(current => {
            if (!ids.some(id => current.has(id))) return current;
            const next = new Set(current);
            ids.forEach(id => next.delete(id));
            return next;
        });
    }, []);
    const { highlightedId } = useCommentLink({
        revealAncestors,
        markerId: point.id, active, loading, comments: commentsWithSubmissions, setComments, listRef: commentListRef,
    });
    const replyQuoteShown = Boolean(renderedReply && replyVisible);
    const replyQuoteText = renderedReply
        ? commentText(renderedReply)
        : '';

    const renderThread = (nodes: UGCCommentNode[], displayDepth = 0, threadUid?: string): React.ReactNode => {
        // Cap indentation, but keep the actual ancestry for folding deep threads.
        return nodes.map(comment => {
            const rootUid = threadUid ?? threadAuthorUid(comment);
            return (
                <div className={styles.thread} key={comment.id} data-depth-limit={displayDepth === MAX_DISPLAY_DEPTH || undefined}>
                    {comment.type === 'placeholder' ? (
                        <CommentPlaceholder comment={comment} displayDepth={displayDepth} highlighted={highlightedId === comment.id} />
                    ) : <CommentItem
                        point={point}
                        setComments={setComments}
                        highlighted={highlightedId === comment.id}
                        comment={comment}
                        rootUid={rootUid}
                        displayDepth={displayDepth}
                        isOwn={comment.author?.publicUid === userUid}
                        canEditOthers={canEditOthers}
                        canInteract={active && !savingAttachment}
                        actionPending={actionPendingIds.has(comment.id) || submittingCommentIds.has(comment.id)}
                        deleteConfirming={deleteConfirmation?.key === comment.id}
                        onVote={handleVote}
                        onFlag={handleFlag}
                        onEdit={handleEdit}
                        onDelete={handleDelete}
                        onTranslate={handleTranslate}
                        onReply={handleReply}
                        onToolbarDismiss={clearDeleteConfirmation}
                    />}
                    {comment.replies.length > 0 && (
                        <ThreadReplies
                            comment={comment}
                            rootUid={rootUid}
                            expanded={!collapsed.has(comment.id)}
                            onToggle={toggleThread}
                            onResize={updateBlur}
                        >
                            {() => renderThread(comment.replies, Math.min(displayDepth + 1, MAX_DISPLAY_DEPTH), rootUid)}
                        </ThreadReplies>
                    )}
                </div>
            );
        });
    };

    return (
        <section
            ref={commentsPanelRef}
            className={styles.commentsPanel}
            data-replying={replyQuoteShown ? 'true' : 'false'}
            aria-label={`${pointName}}`}
        >
            <div
                className={styles.commentList}
                data-loading={loading ? 'true' : 'false'}
                data-comment-list="true"
                ref={commentListRef}
                onScroll={updateBlur}
            >
                <div className={styles.commentContent} data-comment-content="true">
                    {renderThread(commentsWithSubmissions)}
                    {loading && comments.length === 0 && (
                        <div className={styles.commentStatus}>{tUI('common.loading')}</div>
                    )}
                    {error && (
                        <div className={styles.commentStatus}>{error}</div>
                    )}
                    <div
                        className={styles.commentDivider}
                        data-has-comments={hasComments ? 'true' : 'false'}
                        aria-hidden="true"
                    ></div>
                    <div className={styles.commentRule}>{footerText}</div>
                </div>
            </div>
            <AdaptiveLinearBlur
                targetRef={commentListRef}
                visible={blurVisible}
                side="bottom"
                strength={8}
                falloffPercentage={100}
                className={classNames(styles.commentBottomBlur, {
                    [styles.commentBottomBlurVisible]: blurVisible,
                })}
            />
            <CommentComposer
                ref={inputBarRef}
                className={styles.commentInputBar}
                active={active}
                editorRef={inputRef}
                editorElementRef={inputSurfaceRef}
                value={inputValue}
                maxLength={COMMENT_MAX_LENGTH}
                placeholder={tUI('detail.comments.placeholder')}
                disabled={inputDisabled}
                onEditorReady={updateBlur}
                onChange={setInputValue}
                onSubmit={() => void handleSubmit()}
                onKeyDown={handleKeyDown}
                submitLabel={tUI(editTarget ? 'detail.comments.submitEdit' : 'detail.comments.submit')}
                replying={replyQuoteShown}
                replyPreview={(
                    <div className={styles.commentReplyQuote}>
                        <CommentContent content={replyQuoteText} />
                    </div>
                )}
                busy={savingAttachment}
                onPasteCapture={event => {
                    if (!canChangeAttachment || inputDisabled) return;
                    const files = clipboardImages(event.clipboardData);
                    if (!files.length) return;
                    event.preventDefault();
                    event.stopPropagation();
                    addAttachments(files);
                }}
                attachmentPreview={canChangeAttachment && attachments.length > 0 && (
                    <AttachmentList>
                        {attachments.map((item, index) => {
                            const name = 'file' in item ? item.file.name : `${tUI('detail.comments.screenshot')} ${index + 1}`;
                            const file = 'file' in item ? item.file : editTarget?.snapshotId
                                ? getUGCCommentAttachmentUrl(editTarget.id, editTarget.snapshotId, item.id) : null;
                            if (!file) return null;
                            return (
                                <AttachmentRow
                                    key={'file' in item ? item.key : item.id}
                                    file={file}
                                    name={name}
                                    clearLabel={tUI('detail.comments.removeScreenshot')}
                                    disabled={inputDisabled}
                                    onRemove={() => {
                                        setAttachments(attachments.filter(other => other !== item));
                                        setError('');
                                    }}
                                >
                                    <label>
                                        <Checkbox
                                            checked={item.spoiler}
                                            disabled={inputDisabled}
                                            aria-description={name}
                                            onChange={() => setAttachments(attachments.map(other =>
                                                other === item ? { ...item, spoiler: !item.spoiler } : other))}
                                        />
                                        {tUI('detail.comments.markScreenshotSpoiler')}
                                    </label>
                                </AttachmentRow>
                            );
                        })}
                    </AttachmentList>
                )}
                sideAction={(
                    <div className={styles.composerActions}>
                        {canChangeAttachment && (
                            <div className={styles.commentAttach}>
                                <input
                                    ref={attachmentInputRef}
                                    type="file"
                                    accept={UPLOAD_ACCEPT}
                                    hidden
                                    multiple
                                    onChange={event => {
                                        const files = Array.from(event.currentTarget.files ?? []);
                                        event.currentTarget.value = '';
                                        addAttachments(files);
                                    }}
                                />
                                <button
                                    type="button"
                                    className={styles.commentEmojiButton}
                                    disabled={inputDisabled}
                                    aria-label={tUI('detail.comments.attachScreenshot')}
                                    title={tUI('detail.comments.attachScreenshot')}
                                    onClick={() => {
                                        if (requireAuth()) attachmentInputRef.current?.click();
                                    }}
                                >
                                    <ImageIcon aria-hidden="true" />
                                </button>
                            </div>
                        )}
                        <div
                            ref={emojiPickerRef}
                            className={styles.commentEmojiPickerRoot}
                            onPointerEnter={() => openEmojiPicker()}
                            onPointerLeave={scheduleEmojiClose}
                            onFocusCapture={() => openEmojiPicker(true)}
                            onBlurCapture={scheduleEmojiClose}
                        >
                            <button
                                type="button"
                                className={styles.commentEmojiButton}
                                disabled={inputDisabled}
                                aria-label={tUI('detail.comments.emojiPicker')}
                                aria-expanded={emojiPickerOpen}
                                aria-haspopup="grid"
                                onPointerDown={(event) => event.preventDefault()}
                                onClick={() => {
                                    openEmojiPicker(true);
                                }}
                            >
                                <EmojiIcon aria-hidden="true" />
                            </button>
                            {emojiPickerMounted && (
                                <div
                                    ref={emojiLayerRef}
                                    className={styles.commentEmojiPicker}
                                    data-open={emojiPickerVisible ? 'true' : 'false'}
                                    aria-hidden={!emojiPickerOpen}
                                    role="grid"
                                    aria-label={tUI('detail.comments.emojiPicker')}
                                >
                                    {COMMENT_EMOJI_IDS.map((id) => (
                                        <button
                                            key={id}
                                            type="button"
                                            className={styles.commentEmojiOption}
                                            role="gridcell"
                                            aria-label={commentEmojiToken(id)}
                                            title={commentEmojiToken(id)}
                                            tabIndex={emojiPickerOpen ? 0 : -1}
                                            onPointerDown={(event) => event.preventDefault()}
                                            onClick={() => handleEmojiSelect(id)}
                                        >
                                            <img
                                                src={getCommentEmojiUrl(id)}
                                                alt=""
                                                draggable={false}
                                            />
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    </div>
                )}
            />
        </section>
    );
};

const Comments = (props: Props) => {
    const uid = useAuthStore((state) => state.sessionUser?.uid);
    const sessionOwnerVersion = useAuthStore((state) => state.sessionOwnerVersion);
    // Drafts and asynchronous actions belong to one account and point. A
    // background session refresh may update metadata without releasing this
    // lifetime; explicit login/logout/account changes still advance the owner.
    return <CommentsPanel key={`${props.point.id}:${uid ?? ''}:${sessionOwnerVersion}`} {...props} />;
};

export default Comments;
