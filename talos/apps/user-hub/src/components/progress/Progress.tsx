import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslateUI } from '@hub/locale';
import {
    getHistory,
    restoreSnapshot,
    snapshotIds,
    type HistoryPage,
    type Snapshot,
} from '../../api/progress';
import { isUnauthorized } from '../../api/client';
import { useAuthStore } from '@main/store/auth';
import { formatAbsoluteTime } from '@main/lib/format/time';
import { usePresence } from '@main/lib/dom/usePresence';
import { HttpRequestError } from '@main/services/http/request';
import { PillButton } from '@main/component/button/button';
import PopoverTooltip from '@main/component/popover/popover';
import WindowList from './WindowList';
import PointChange, { type Change } from './PointChange';
import styles from './progress.module.scss';

type Review = {
    from: Snapshot;
    to: Snapshot;
    changes: Change[];
    restore: boolean;
    added: number;
    clears: boolean;
};
type Props = { uid: string; onUnauthorized: () => void };

async function compare(
    from: Snapshot,
    to: Snapshot,
    restore: boolean,
    signal: AbortSignal,
): Promise<Review> {
    const [{ pointIds: before }, { pointIds: after, visible }] =
        await Promise.all([
            snapshotIds(from.version, signal),
            snapshotIds(to.version, signal),
        ]);
    const oldIds = new Set(before);
    const newIds = new Set(after);
    const added = after
        .filter((id) => !oldIds.has(id))
        .map((id) => ({ id, added: true }));
    const removed = before
        .filter((id) => !newIds.has(id))
        .map((id) => ({ id, added: false }));
    return {
        from,
        to,
        restore,
        clears: visible === 0,
        added: added.length,
        changes: [...added, ...removed],
    };
}

const isStale = (cause: unknown) =>
    cause instanceof HttpRequestError && [404, 409].includes(cause.status);

const number = (version: number) => (
    <bdi className={styles.number} dir='ltr'>
        <span>№</span>
        {version}
    </bdi>
);

function Delta({
    added,
    removed,
}: {
    added: number | null;
    removed: number | null;
}) {
    return (
        <span className={styles.delta} dir='ltr'>
            {added ? <strong className={styles.plus}>+{added}</strong> : null}
            {removed ? (
                <strong className={styles.minus}>−{removed}</strong>
            ) : null}
            {!added && !removed && '—'}
        </span>
    );
}

export default function Progress({ uid, onUnauthorized }: Props) {
    const locale = useLocale();
    const translate = useTranslateUI();
    const t = (key: string) => translate('userHub.progress.' + key);
    const [page, setPage] = useState<HistoryPage>();
    const [selected, select] = useState<number[]>([]);
    const [review, setReview] = useState<Review>();
    const [reviewOpen, setReviewOpen] = useState(false);
    const { visible } = usePresence({
        open: reviewOpen,
        exitDuration: 150,
        onAfterClose: () => setReview(undefined),
    });
    const showReview = (next: Review) => {
        setReview(next);
        setReviewOpen(true);
    };
    const [comparison, setComparison] = useState<Review>();
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const reload = () => {
        // Retire the old revision before the refresh effect can start a request.
        setPage(undefined);
        setRefresh((i) => i + 1);
    };
    const request = useRef<AbortController | null>(null);
    const auth = useRef(onUnauthorized);
    useEffect(() => {
        auth.current = onUnauthorized;
    });
    useEffect(() => {
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setFailed(false);
        setReview(undefined);
        setReviewOpen(false);
        setComparison(undefined);
        select([]);
        void getHistory(controller.signal)
            .then((result) => {
                if (!controller.signal.aborted) setPage(result);
            })
            .catch((cause: unknown) => {
                if (controller.signal.aborted) return;
                if (isUnauthorized(cause)) auth.current();
                else setFailed(true);
            })
            .finally(() => {
                if (!controller.signal.aborted) setBusy(false);
            });
        return () => {
            controller.abort();
            request.current?.abort();
        };
    }, [refresh]);

    const latest = page?.items[0];
    const chosen =
        page?.items.filter((item) => selected.includes(item.version)) ?? [];
    const target = chosen[chosen.length - 1];
    const newer = chosen.length === 2 ? chosen[0] : undefined;
    useEffect(() => {
        if (!newer || !target) return;
        const controller = new AbortController();
        void compare(target, newer, false, controller.signal)
            .then((result) => {
                if (!controller.signal.aborted) setComparison(result);
            })
            .catch((cause: unknown) => {
                if (controller.signal.aborted) return;
                if (isUnauthorized(cause)) auth.current();
                else if (isStale(cause)) reload();
                else setFailed(true);
            });
        return () => controller.abort();
    }, [target, newer]);
    const toggle = (v: number) => {
        setComparison(undefined);
        setFailed(false);
        select((previous) =>
            previous.includes(v)
                ? previous.filter((id) => id !== v)
                : [...previous.slice(-1), v],
        );
    };
    const run = async (operation: 'compare' | 'preview' | 'restore') => {
        if (
            !latest ||
            !page ||
            busy ||
            !target ||
            useAuthStore.getState().sessionUser?.uid !== uid
        )
            return;
        const controller = new AbortController();
        request.current = controller;
        const { signal } = controller;
        setFailed(false);
        setBusy(true);
        try {
            if (operation === 'restore') {
                if (!review?.restore || review.clears || !review.changes.length)
                    return;
                await restoreSnapshot(page, review.to.version, signal);
                if (
                    signal.aborted ||
                    useAuthStore.getState().sessionUser?.uid !== uid
                )
                    return;
                if (typeof BroadcastChannel !== 'undefined') {
                    const channel = new BroadcastChannel('atlos-map-restore');
                    channel.postMessage(uid);
                    channel.close();
                }
                reload();
                return;
            }
            if (operation === 'compare' && newer) {
                const result = await compare(target, newer, false, signal);
                if (!signal.aborted) {
                    setComparison(result);
                    showReview(result);
                }
                return;
            }
            const preview = await compare(latest, target, true, signal);
            if (!signal.aborted) showReview(preview);
        } catch (cause) {
            if (signal.aborted) return;
            if (isUnauthorized(cause)) auth.current();
            else if (operation === 'restore' || isStale(cause)) reload();
            else setFailed(true);
        } finally {
            if (!signal.aborted) setBusy(false);
        }
    };

    const row = (item: Snapshot) => {
        const { added, removed } =
            item === newer && comparison
                ? {
                      added: comparison.added,
                      removed: comparison.changes.length - comparison.added,
                  }
                : item;
        const kind =
            added && removed
                ? 'mix'
                : added
                  ? 'add'
                  : removed
                    ? 'remove'
                    : 'none';
        return (
            <button
                type='button'
                className={styles.row}
                data-kind={kind}
                disabled={busy}
                aria-pressed={selected.includes(item.version)}
                onClick={() => toggle(item.version)}
            >
                <span className={styles.version}>{number(item.version)}</span>
                <span className={styles.source}>
                    <strong>
                        {t(
                            item.source === 'restore'
                                ? 'restoreSource'
                                : item.source,
                        )}
                        {item.restoredFrom && <> {number(item.restoredFrom)}</>}
                    </strong>
                    <time>
                        {item.createdAt
                            ? formatAbsoluteTime(new Date(item.createdAt), {
                                  locale,
                              })
                            : '—'}
                    </time>
                </span>
                <span className={styles.kind}>
                    {kind === 'none' ? (
                        '—'
                    ) : (
                        <PopoverTooltip
                            content={t(kind)}
                            placement='top'
                            gap={8}
                        >
                            <span aria-label={t(kind)}>
                                {{ add: 'A', remove: 'D', mix: 'M' }[kind]}
                            </span>
                        </PopoverTooltip>
                    )}
                </span>
                <span className={styles.total}>
                    {item.total.toLocaleString(locale)}
                </span>
                {newer && item !== newer ? (
                    <span />
                ) : newer && !comparison ? (
                    <span>{failed ? '—' : '…'}</span>
                ) : (
                    <Delta added={added} removed={removed} />
                )}
            </button>
        );
    };

    return (
        <section
            className={styles.panel}
            aria-label={t('title')}
            aria-busy={busy}
        >
            {failed && !page && (
                <PillButton
                    showCloseIcon={false}
                    onClick={reload}
                >
                    {translate('userHub.retry')}
                </PillButton>
            )}
            {busy && !page && (
                <p role='status'>{translate('common.loading')}</p>
            )}
            {page && !latest && <p>{t('empty')}</p>}
            {latest && page && (
                <div className={styles.stack}>
                    {review && (
                        <div
                            className={styles.detail}
                            data-visible={visible}
                            inert={!reviewOpen}
                            aria-hidden={!reviewOpen}
                        >
                            <div className={styles.toolbar}>
                                <div className={styles.reviewTitle}>
                                    <h2>
                                        {t(
                                            review.restore
                                                ? 'preview'
                                                : 'compare',
                                        )}
                                    </h2>
                                    <div className={styles.range} dir='ltr'>
                                        {number(review.from.version)}
                                        <span className={styles.arrow}>»</span>
                                        {number(review.to.version)}
                                    </div>
                                </div>
                                <PillButton
                                    showCloseIcon={false}
                                    disabled={busy}
                                    onClick={() => setReviewOpen(false)}
                                >
                                    {t('back')}
                                </PillButton>
                                {review.restore && !review.clears && (
                                    <PillButton
                                        showCloseIcon={false}
                                        schema='dark'
                                        className={styles.danger}
                                        disabled={
                                            busy || !review.changes.length
                                        }
                                        onClick={() => void run('restore')}
                                    >
                                        {t('confirm')}
                                    </PillButton>
                                )}
                            </div>
                            <div className={styles.summary}>
                                <span>{t('total')}</span>
                                <bdi dir='ltr'>
                                    {review.from.total.toLocaleString(locale)}{' '}
                                    <span className={styles.arrow}>»</span>{' '}
                                    {review.to.total.toLocaleString(locale)}
                                </bdi>
                                <Delta
                                    added={review.added}
                                    removed={
                                        review.changes.length - review.added
                                    }
                                />
                                {review.restore && review.clears && (
                                    <span className={styles.note}>
                                        {t('readOnly')}
                                    </span>
                                )}
                            </div>
                            {review.changes.length ? (
                                <WindowList
                                    key='changes'
                                    items={review.changes}
                                    render={(change) => (
                                        <PointChange change={change} />
                                    )}
                                    id={(change) => change.id}
                                    height={56}
                                    label={t('delta')}
                                />
                            ) : (
                                <p>{t('same')}</p>
                            )}
                        </div>
                    )}
                    <div
                        className={styles.history}
                        data-visible={!reviewOpen}
                        inert={reviewOpen}
                        aria-hidden={reviewOpen}
                    >
                        <div className={styles.toolbar}>
                            <div className={styles.reviewTitle}>
                                <h2>{t('title')}</h2>
                                {newer && (
                                    <div className={styles.range} dir='ltr'>
                                        {number(target.version)}
                                        <span className={styles.arrow}>»</span>
                                        {number(newer.version)}
                                    </div>
                                )}
                            </div>
                            <PillButton
                                showCloseIcon={false}
                                disabled={
                                    busy ||
                                    chosen.length !== 1 ||
                                    target === latest
                                }
                                onClick={() => void run('preview')}
                            >
                                {t('restore')}
                            </PillButton>
                            <PillButton
                                showCloseIcon={false}
                                schema='dark'
                                disabled={
                                    busy || !newer || (!comparison && !failed)
                                }
                                onClick={() =>
                                    comparison
                                        ? showReview(comparison)
                                        : void run('compare')
                                }
                            >
                                {t('compare')}
                            </PillButton>
                        </div>
                        <div className={styles.columns}>
                            <span>{t('version')}</span>
                            <span>{t('source')}</span>
                            <span>{t('operation')}</span>
                            <span>{t('total')}</span>
                            <span>{t('delta')}</span>
                        </div>
                        <WindowList
                            key='history'
                            items={page.items}
                            render={row}
                            id={(item) => item.version}
                            height={80}
                            label={t('title')}
                        />
                    </div>
                </div>
            )}
        </section>
    );
}
