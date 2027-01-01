import { useEffect, useId, useRef, useState } from 'react';
import type { GraphicsAttempt, GraphicsInfo, RetryAction } from '@endfield/noclip-viewer/host';
import { EntryButton } from '@/component/button/EntryButton';
import { useLocale, useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import type { Submission } from '@/services/feedback';
import { useWorld } from './locale';
import { feedbackFailure, MAX_ISSUE_NOTES, worldIssue } from './issue';
import { failureHelp } from './failure-help';
import type { startupProblem } from './runtime';
import styles from './failure.module.scss';

interface Props {
    reason: string;
    retry?: RetryAction;
    graphics?: GraphicsInfo;
    attempts?: readonly GraphicsAttempt[];
    scene?: boolean;
    problem?: ReturnType<typeof startupProblem>;
    stop?: () => void;
}

type Status = 'sending' | 'sent' | 'queued' | ReturnType<typeof feedbackFailure>;

function IssueForm({
    reason, retry, graphics, scene, attempts, enabled = true,
}: Omit<Props, 'problem' | 'stop'> & { enabled?: boolean }) {
    const t = useTranslateUI();
    const locale = useLocale();
    const privacyId = useId();
    const [status, setStatus] = useState<Status>();
    const [ticket, setTicket] = useState('');
    const [notes, setNotes] = useState('');
    const attempt = useRef<Submission | null>(null);
    const sending = useRef(false);
    const send = async () => {
        if (!enabled || sending.current || ticket) return;
        sending.current = true;
        setStatus('sending');
        try {
            attempt.current ??= worldIssue(reason, locale, graphics, scene, { notes, attempts });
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
    const retryLabel = retry?.mode === 'webgl2' ? failure.retryWebGL2 :
        retry?.mode === 'reduced' ? failure.retryReduced : failure.retry;
    const noticeText = status === 'rateLimited' || status === 'sending'
        ? t(`feedback.${status}`) ?? (status === 'sending' ? '…' : failure.failed)
        : status ? failure[status].replace('{ticket}', ticket) : '';
    const fonts = useFontRegion([{
        faces: ['h', 'm'], localized: 'ui',
        text: notice + failure.notes + retryLabel + sendLabel + noticeText,
    }]);
    return (
        <form ref={fonts} onSubmit={event => { event.preventDefault(); void send(); }} aria-busy={status === 'sending'}>
            {enabled && (
                <>
                    <p className={styles.description} id={privacyId}>{notice}</p>
                    <label className={styles.notes}>
                        <span>{failure.notes}</span>
                        <textarea
                            rows={2}
                            maxLength={MAX_ISSUE_NOTES}
                            dir="auto"
                            value={notes}
                            disabled={attempt.current !== null}
                            onChange={event => setNotes(event.target.value)}
                        />
                    </label>
                </>
            )}
            <div className={styles.actions}>
                {retry && (
                    <EntryButton label={retryLabel} onClick={retry.run} disabled={status === 'sending'} />
                )}
                {enabled && (
                    <EntryButton type="submit" label={sendLabel} aria-describedby={privacyId}
                        disabled={!!ticket || status === 'sending'} />
                )}
            </div>
            <p role="status" className={styles.result}>{noticeText}</p>
        </form>
    );
}

export function Failure({ reason, retry, graphics, scene, attempts, problem, stop }: Props) {
    // Device discovery can fail while the first scene is still being prefetched.
    useEffect(() => { stop?.(); }, [stop]);
    const locale = useLocale();
    const { failure } = useWorld();
    const unsupported = !scene && (problem === 'api' || problem === 'runtime' ||
        graphics?.compatibilityOnly || graphics?.failure === 'no-adapter' ||
        graphics?.failure === 'no-api' || graphics?.failure === 'unsupported');
    const heading = unsupported ? failure.unsupported : failure.title;
    const guidance = scene ? '' : failureHelp(failure.help, problem, graphics);
    const fonts = useFontRegion([{ faces: ['h', 'm'], localized: 'ui', text: heading + guidance }]);
    return (
        <section className={styles.notice} ref={fonts} dir={locale === 'ar-SA' ? 'rtl' : 'ltr'} aria-labelledby="world-failure-title">
            <h2 id="world-failure-title">{heading}</h2>
            {guidance && <p className={styles.guidance}>{guidance}</p>}
            <p className={styles.reason} role="alert" dir="auto">{reason}</p>
            <IssueForm reason={reason} graphics={graphics} scene={scene} attempts={attempts}
                retry={unsupported ? undefined : retry} enabled={problem !== 'insecure'} />
        </section>
    );
}

export function RecoveredReport({ attempts }: { attempts: readonly GraphicsAttempt[] }) {
    const { failure } = useWorld();
    const fonts = useFontRegion([{ faces: ['h', 'm'], localized: 'ui', text: failure.recovered }]);
    const first = attempts[0];
    if (!first) return null;
    return (
        <details className={styles.recovered} ref={fonts}>
            <summary>{failure.recovered}</summary>
            <p className={styles.reason} dir="auto">{first.reason}</p>
            <IssueForm reason={first.reason} graphics={first.graphics} attempts={attempts} />
        </details>
    );
}
