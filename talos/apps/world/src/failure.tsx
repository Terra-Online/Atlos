import { useRef, useState } from 'react';
import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
import { EntryButton } from '@/component/button/EntryButton';
import { useLocale, useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import type { Submission } from '@/services/feedback';
import { UGCClientError } from '@/services/ugc/error';
import { useWorld } from './locale';
import { worldIssue } from './issue';
import styles from './failure.module.scss';

interface Props {
    reason: string;
    retry: () => void;
    graphics?: GraphicsInfo;
    scene?: boolean;
}

type Status = 'sending' | 'sent' | 'rateLimited' | 'unconfirmed' | 'failed';

export function Failure({ reason, retry, graphics, scene }: Props) {
    const t = useTranslateUI();
    const locale = useLocale();
    const [status, setStatus] = useState<Status>();
    const [ticket, setTicket] = useState('');
    const attempt = useRef<Submission | null>(null);
    const sending = useRef(false);
    const send = async () => {
        if (sending.current || ticket) return;
        sending.current = true;
        setStatus('sending');
        try {
            attempt.current ??= worldIssue(reason, locale, graphics, scene);
            const { submitFeedback } = await import('@/services/feedback');
            const receipt = await submitFeedback(attempt.current);
            if (!/^OEMIS-B\d{3,}$/.test(receipt.ticket)) {
                setStatus('unconfirmed');
                return;
            }
            setTicket(receipt.ticket);
            setStatus('sent');
        } catch (error) {
            if (error instanceof UGCClientError && error.status === 429) setStatus('rateLimited');
            else if (error instanceof UGCClientError && error.status === 409) setStatus('unconfirmed');
            else setStatus('failed');
        } finally {
            sending.current = false;
        }
    };
    const { failure } = useWorld();
    const { title: heading, notice, retry: retryLabel, send: sendLabel } = failure;
    const noticeText = status === 'rateLimited' || status === 'sending'
        ? t(`feedback.${status}`) ?? (status === 'sending' ? '…' : failure.failed)
        : status ? failure[status].replace('{ticket}', ticket) : '';
    const fonts = useFontRegion([{
        faces: ['h', 'm'], localized: 'ui',
        text: heading + notice + retryLabel + sendLabel + noticeText,
    }]);
    return (
        <section className={styles.notice} ref={fonts} dir={locale === 'ar-SA' ? 'rtl' : 'ltr'} aria-labelledby="world-failure-title">
            <h2 id="world-failure-title">{heading}</h2>
            <p className={styles.reason} role="alert" dir="auto">{reason}</p>
            <p className={styles.description} id="world-feedback-privacy">{notice}</p>
            <div className={styles.actions}>
                <EntryButton label={retryLabel} onClick={retry} disabled={status === 'sending'} />
                <EntryButton label={sendLabel} aria-describedby="world-feedback-privacy"
                    onClick={() => void send()} disabled={!!ticket || status === 'sending'} />
            </div>
            <p role="status" className={styles.result}>{noticeText}</p>
        </section>
    );
}
