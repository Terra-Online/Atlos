import { useEffect, useRef, useState } from 'react';
import type { GraphicsInfo } from '@endfield/noclip-viewer/host';
import { EntryButton } from '@/component/button/EntryButton';
import { useLocale, useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import type { Submission } from '@/services/feedback';
import { useWorld } from './locale';
import { feedbackFailure, worldIssue } from './issue';
import { failureHelp } from './failure-help';
import type { startupProblem } from './runtime';
import styles from './failure.module.scss';

interface Props {
    reason: string;
    retry: () => void;
    reduced?: boolean;
    graphics?: GraphicsInfo;
    scene?: boolean;
    problem?: ReturnType<typeof startupProblem>;
    stop?: () => void;
}

type Status = 'sending' | 'sent' | 'queued' | ReturnType<typeof feedbackFailure>;

export function Failure({ reason, retry, reduced, graphics, scene, problem, stop }: Props) {
    // Device discovery can fail while the first scene is still being prefetched.
    useEffect(() => { stop?.(); }, [stop]);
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
            setStatus(receipt.queued ? 'queued' : 'sent');
        } catch (error) {
            setStatus(feedbackFailure(error));
        } finally {
            sending.current = false;
        }
    };
    const { failure } = useWorld();
    const { notice, send: sendLabel } = failure;
    const unsupported = !scene && (problem === 'api' || problem === 'runtime' ||
        graphics?.compatibilityOnly || graphics?.failure === 'no-adapter' ||
        graphics?.failure === 'no-api' || graphics?.failure === 'unsupported');
    const heading = unsupported ? failure.unsupported : failure.title;
    // A power preference can pick the same lost GPU even after a manual retry.
    const stopped = !scene && graphics?.failure === 'device-removed' && graphics.reduced;
    const retryLabel = reduced ? failure.retryReduced : failure.retry;
    const guidance = scene ? '' : failureHelp(failure.help, problem, graphics);
    const noticeText = status === 'rateLimited' || status === 'sending'
        ? t(`feedback.${status}`) ?? (status === 'sending' ? '…' : failure.failed)
        : status ? failure[status].replace('{ticket}', ticket) : '';
    const fonts = useFontRegion([{
        faces: ['h', 'm'], localized: 'ui',
        text: heading + guidance + notice + retryLabel + sendLabel + noticeText,
    }]);
    return (
        <section className={styles.notice} ref={fonts} dir={locale === 'ar-SA' ? 'rtl' : 'ltr'} aria-labelledby="world-failure-title">
            <h2 id="world-failure-title">{heading}</h2>
            {guidance && <p className={styles.guidance}>{guidance}</p>}
            <p className={styles.reason} role="alert" dir="auto">{reason}</p>
            {problem !== 'insecure' && <p className={styles.description} id="world-feedback-privacy">{notice}</p>}
            <div className={styles.actions}>
                {!unsupported && !stopped && (
                    <EntryButton label={retryLabel} onClick={retry} disabled={status === 'sending'} />
                )}
                {problem !== 'insecure' && (
                    <EntryButton label={sendLabel} aria-describedby="world-feedback-privacy"
                        onClick={() => void send()} disabled={!!ticket || status === 'sending'} />
                )}
            </div>
            <p role="status" className={styles.result}>{noticeText}</p>
        </section>
    );
}
