import { Fragment, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type FormEvent } from 'react';
import HeadbarToggleIcon from '@/assets/logos/close.svg?react';
import ImageIcon from '@/assets/logos/images.svg?react';
import FeedbackIcon from '@/assets/images/UI/feedback.svg?react';
import Modal from '@/component/modal/modal';
import modalStyles from '@/component/modal/modal.module.scss';
import { useTranslateUI } from '@/locale';
import { linkTpl } from '@/lib/i18n/docsLink';
import CommentComposer from '@/component/shared/comments/CommentComposer';
import type { CommentEditorHandle } from '@/component/shared/comments/commentEditor';
import { getAuthBase, getAuthHeaders, requestJson } from '@/services/http';
import { readUGCError, UGCClientError } from '@/services/ugc/error';
import { HEIC_EXT_RE, UPLOAD_ACCEPT, uploadErrorText, validateUploadImage } from '@/services/ugc/imageUpload';
import uploadStyles from '@/component/shared/ugc/imageUpload.module.scss';
import styles from './feedback.module.scss';

const MAX_LENGTH = 500;
// Keep the draft within the attachment limits enforced by /feedback/v1.
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024;
const DISCORD_FORUM = 'https://discord.gg/qRGPbRXTQx';
type Status = 'sent' | 'queued' | 'unconfirmed' | 'rateLimited' | 'failed';
type Attachment = { id: number; file: File };

function AttachmentRow({ file, clearLabel, disabled, onRemove }: {
    file: File;
    clearLabel: string;
    disabled: boolean;
    onRemove: () => void;
}) {
    const thumbnail = useRef<HTMLImageElement>(null);
    const [loaded, setLoaded] = useState(false);

    useEffect(() => {
        const img = thumbnail.current;
        if (!img) return;
        const preview = URL.createObjectURL(file);
        img.src = preview;
        return () => URL.revokeObjectURL(preview);
    }, [file]);

    return (
        <button
            className={styles.attachment}
            type="button"
            aria-label={`${clearLabel} ${file.name}`}
            title={clearLabel}
            disabled={disabled}
            onClick={onRemove}
        >
            <span className={styles.thumbnail} aria-hidden="true">
                {!loaded && <ImageIcon />}
                <img ref={thumbnail} alt="" hidden={!loaded}
                    onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />
            </span>
            <span className={styles.filename}>{file.name}</span>
        </button>
    );
}

export default function FeedbackModal({ open, onClose }: { open: boolean; onClose: () => void }) {
    const t = useTranslateUI();
    const [value, setValue] = useState('');
    const [pending, setPending] = useState(false);
    const [status, setStatus] = useState<Status | null>(null);
    const [images, setImages] = useState<Attachment[]>([]);
    const [imageError, setImageError] = useState<UGCClientError | null>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const editorRef = useRef<CommentEditorHandle>(null);
    const editorElementRef = useRef<HTMLDivElement>(null);
    const attempt = useRef<{ body: string; images: Attachment[]; id: string } | null>(null);
    const nextImageId = useRef(0);
    const inFlight = useRef(false);

    const addImages = (files: File[]) => {
        if (!files.length || inFlight.current) return;
        setStatus(null);
        if (images.length + files.length > MAX_ATTACHMENTS) {
            setImageError(new UGCClientError('Too many attachments.', 'FEEDBACK_ATTACHMENT_COUNT'));
            return;
        }
        try {
            files.forEach(validateUploadImage);
        } catch (error) {
            if (error instanceof UGCClientError) setImageError(error);
            return;
        }
        const totalBytes = images.reduce((total, { file }) => total + file.size, 0)
            + files.reduce((total, file) => total + file.size, 0);
        if (totalBytes > MAX_ATTACHMENT_BYTES) {
            setImageError(new UGCClientError('Attachments are too large.', 'FEEDBACK_ATTACHMENT_TOTAL'));
            return;
        }
        setImages([...images, ...files.map((file) => ({ id: nextImageId.current++, file }))]);
        setImageError(null);
    };

    const selectImages = (event: ChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        addImages(files);
    };

    const pasteImages = (event: ClipboardEvent<HTMLDivElement>) => {
        const clipboard = event.clipboardData;
        const files = Array.from(clipboard?.files ?? []);
        const candidates = files.length ? files : Array.from(clipboard?.items ?? [])
            .filter((item) => item.kind === 'file')
            .flatMap((item) => item.getAsFile() ?? []);
        const pasted = candidates.filter((file) => file.type.startsWith('image/') || HEIC_EXT_RE.test(file.name));
        if (!pasted.length) return;
        event.preventDefault();
        event.stopPropagation();
        addImages(pasted);
    };

    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const body = (editorRef.current?.getValue() ?? value).trim();
        if (!body || body.length > MAX_LENGTH || inFlight.current) return;
        inFlight.current = true;
        setPending(true);
        setStatus(null);
        setImageError(null);
        try {
            if (attempt.current?.body !== body || attempt.current.images !== images) {
                attempt.current = { body, images, id: crypto.randomUUID() };
            }
            const submission = { body, submissionId: attempt.current.id };
            let requestBody: string | FormData = JSON.stringify(submission);
            if (images.length) {
                const form = new FormData();
                form.set('body', submission.body);
                form.set('submissionId', submission.submissionId);
                for (const { file } of images) form.append('file', file);
                requestBody = form;
            }
            const receipt = await requestJson<{ queued?: boolean; threadId?: string }>(getAuthBase(), '/feedback/v1', {
                method: 'POST',
                headers: getAuthHeaders(),
                body: requestBody,
            }, readUGCError);
            attempt.current = null;
            setValue('');
            setImages([]);
            setStatus(receipt.queued ? 'queued' : 'sent');
        } catch (error) {
            if (images.length && error instanceof UGCClientError
                && ['unsupportedType', 'fileTooLarge', 'rateLimited', 'FEEDBACK_ATTACHMENT_COUNT', 'FEEDBACK_ATTACHMENT_TOTAL'].includes(error.code)) {
                setImageError(error);
                return;
            }
            const code = error instanceof UGCClientError ? error.status : 0;
            const nextStatus = code === 429 ? 'rateLimited'
                : code === 409 || code === 0 ? 'unconfirmed' : 'failed';
            setStatus(nextStatus);
        } finally {
            inFlight.current = false;
            setPending(false);
        }
    };

    const imageErrorText = !imageError ? null
        : imageError.code === 'FEEDBACK_ATTACHMENT_COUNT' ? t('feedback.attachmentCount')
        : imageError.code === 'FEEDBACK_ATTACHMENT_TOTAL' ? t('feedback.attachmentTotal')
        : uploadErrorText(imageError, t);

    return (
        <Modal
            open={open}
            size="m"
            title={t('feedback.title')}
            icon={<FeedbackIcon aria-hidden="true" />}
            iconScale={0.9}
            onClose={onClose}
            onPasteCapture={pasteImages}
            fontRuns={[
                { faces: ['r', 'h'], text: images.map(({ file }) => file.name).join('') },
            ]}
        >
            <form className={styles.form} onSubmit={(event) => void submit(event)} aria-busy={pending}>
                <p className={modalStyles.modalCopy}>
                    {t('feedback.disclosure').split(/<br\s*\/?>/i).map((line, index) => (
                        <Fragment key={index}>
                            {index > 0 && <br />}
                            {linkTpl(line, DISCORD_FORUM)}
                        </Fragment>
                    ))}
                </p>
                <CommentComposer
                    active={open}
                    editorRef={editorRef}
                    editorElementRef={editorElementRef}
                    value={value}
                    onChange={setValue}
                    maxLength={MAX_LENGTH}
                    placeholder={t('feedback.body')}
                    submitLabel={t('feedback.submit')}
                    emojiEnabled={false}
                    disabled={pending}
                    replying={images.length > 0}
                    replyPreview={images.length > 0 && (
                        <div className={styles.attachments}>
                            {images.map(({ file, id }) => (
                                <AttachmentRow
                                    key={id}
                                    file={file}
                                    clearLabel={t('common.clear')}
                                    disabled={pending}
                                    onRemove={() => {
                                        setImages(images.filter((image) => image.id !== id));
                                        setImageError(null);
                                    }}
                                />
                            ))}
                        </div>
                    )}
                    sideAction={(
                        <button
                            className={styles.attach}
                            type="button"
                            aria-label={t('feedback.attachImage')}
                            title={t('feedback.attachImage')}
                            disabled={pending}
                            onClick={() => imageInputRef.current?.click()}
                        >
                            <HeadbarToggleIcon aria-hidden="true" />
                        </button>
                    )}
                />
                <input
                    ref={imageInputRef}
                    type="file"
                    aria-label={t('feedback.attachImage')}
                    accept={UPLOAD_ACCEPT}
                    multiple
                    onChange={selectImages}
                    hidden
                />
                {imageErrorText && <div className={uploadStyles.uploadHint} role="alert">{imageErrorText}</div>}
                <p className={modalStyles.modalCopy} role="status">
                    {pending ? t('feedback.sending') : status ? t(`feedback.${status}`) : null}
                </p>
            </form>
        </Modal>
    );
}
