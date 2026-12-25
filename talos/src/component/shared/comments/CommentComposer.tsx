import { type ComponentProps, type ReactNode, type Ref } from 'react';
import classNames from 'classnames';
import SubmitIcon from '@/assets/logos/submit.svg?react';
import ErrorBoundary from '@/component/shared/ErrorBoundary';
import { useRetryImport } from '@/lib/dom/useRetryImport';
import { getCommentLength } from './commentMarkdown';
import type CommentEditor from './commentEditor';
import type { CommentEditorHandle } from './commentEditor';
import styles from './commentEditor.module.scss';

const loadEditor = () => import('./commentEditor');

type Props = Omit<ComponentProps<typeof CommentEditor>, 'ref'> & {
    ref?: Ref<HTMLDivElement>;
    editorRef: Ref<CommentEditorHandle>;
    active: boolean;
    submitLabel: string;
    className?: string;
    replyPreview?: ReactNode;
    replying?: boolean;
    onPasteCapture?: ComponentProps<'div'>['onPasteCapture'];
    attachmentPreview?: ReactNode;
    busy?: boolean;
    sideAction?: ReactNode;
};

export default function CommentComposer({
    ref, editorRef, active, submitLabel, className, replyPreview, replying = false, onPasteCapture, attachmentPreview, busy, sideAction, ...editorProps
}: Props) {
    const Editor = useRetryImport(loadEditor, active)?.default;
    const { disabled, emojiEnabled, maxLength, onSubmit, placeholder, value } = editorProps;
    const submitDisabled = !Editor || disabled || !value.trim() || getCommentLength(value, emojiEnabled) > maxLength;

    return (
        <div
            ref={ref}
            onPasteCapture={onPasteCapture}
            className={classNames(styles.commentInputBar, className)}
            aria-busy={busy}
            data-comment-input="true"
            data-replying={replying}
        >
            <div className={styles.commentInputStack}>
                <div className={styles.commentReplyQuoteShell} data-visible={replying} aria-hidden={!replying}>
                    {replyPreview}
                </div>
                {attachmentPreview}
                <div className={styles.commentInputRow} data-has-action={Boolean(sideAction)}>
                    {Editor ? (
                        <ErrorBoundary>
                            <Editor ref={editorRef} {...editorProps} />
                        </ErrorBoundary>
                    ) : (
                        <div className={styles.commentEditorLoading} aria-hidden="true">
                            <span className={styles.commentInputPlaceholder}>{placeholder}</span>
                        </div>
                    )}
                    {sideAction}
                    <button
                        type={onSubmit ? 'button' : 'submit'}
                        className={styles.commentSubmit}
                        disabled={submitDisabled}
                        onClick={onSubmit}
                        aria-label={submitLabel}
                    >
                        <SubmitIcon aria-hidden="true" />
                    </button>
                </div>
            </div>
        </div>
    );
}
