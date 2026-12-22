import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslateUI } from '@/locale';
import Modal from '@/component/modal/modal';
import AnnouncementIcon from '@/assets/logos/announce.svg?react';
import { EntryButton } from '@/component/button/EntryButton';
import modalStyles from '@/component/modal/modal.module.scss';
import { SUBREGION_TO_REGION_MAP } from '@/services/routing/protocol';
import { loadCatalog, previewLink } from '@/services/noclip/client';
import { openPreview } from '@/services/noclip/preview';
import type { Catalog } from '@/services/noclip/types';
import styles from './detail.module.scss';

const noticeKey = 'oem-world-notice';
const untilKey = 'oem-world-notice-until';
const threeDays = 3 * 24 * 60 * 60 * 1000;
let confirmedInMemory = false;

function confirmNotice(remember: boolean) {
    if (remember) {
        try {
            localStorage.setItem(untilKey, String(Date.now() + threeDays));
            return;
        } catch {
            // Fall back to this tab if persistent storage is unavailable.
        }
    }
    try {
        sessionStorage.setItem(noticeKey, 'confirmed');
    } catch {
        confirmedInMemory = true;
    }
}

function pendingNotice() {
    if (confirmedInMemory) return null;
    try {
        const until = Number(localStorage.getItem(untilKey));
        if (Number.isFinite(until) && until > Date.now()) return null;
    } catch {
        // The session decision is independent of persistent storage.
    }
    try {
        // Older builds wrote "1" on display, even when the user cancelled.
        if (sessionStorage.getItem(noticeKey) === 'confirmed') return null;
    } catch {
        // Storage may be disabled. Keep confirmation in this page only.
    }

    // effectiveType describes speed. Even Wi-Fi can be reported as "4g".
    const { connection } = navigator as Navigator & { connection?: { type?: string } };
    if (!navigator.onLine || connection?.type === 'none') return 'offline';
    if (connection?.type === 'cellular') return 'cellular';
    if (connection?.type === 'wifi' || connection?.type === 'ethernet') return 'connected';
    return 'unknown';
}

export default function NoclipPreview({ pointId, regionKey, children }: {
    pointId: string;
    regionKey: string;
    children?: ReactNode;
}) {
    const t = useTranslateUI();
    const [notice, setNotice] = useState<ReturnType<typeof pendingNotice>>(null);
    const [open, setOpen] = useState(false);
    const [catalog, setCatalog] = useState<Catalog | null>(null);
    useEffect(() => {
        let live = true;
        void loadCatalog(regionKey)
            ?.then((value) => {
                if (live) setCatalog(value);
            })
            .catch(() => {
                if (live) setCatalog(null);
            });
        return () => {
            live = false;
        };
    }, [regionKey]);
    const area = catalog?.pointIndex[pointId];
    const available = !!area && SUBREGION_TO_REGION_MAP[area] === regionKey;
    if (!available && !children) return null;
    const proceed = (remember: boolean) => {
        confirmNotice(remember);
        setOpen(false);
        // Open on this click to preserve browser popup activation.
        if (!openPreview(pointId)) window.location.assign(previewLink(pointId));
    };
    const requestPreview = (event: MouseEvent<HTMLAnchorElement>) => {
        const message = pendingNotice();
        if (message) {
            event.preventDefault();
            setNotice(message);
            setOpen(true);
        } else if (event.button === 0 && openPreview(pointId)) {
            event.preventDefault();
        }
    };
    const link = available && (
        <a
            href={previewLink(pointId)}
            target='_blank'
            onClick={requestPreview}
            onAuxClick={(event) => {
                if (event.button === 1) requestPreview(event);
            }}
        >
            {t('detail.noclip.open')}
        </a>
    );
    return (
        <>
            <div
                className={styles.detailDivider}
                data-label={t('detail.noclip.title')}
            />
            <div className={styles.detailAction} data-act='preview'>
                {children}
                {children && available && <span aria-hidden='true'> | </span>}
                {link}
            </div>
            {available && notice && (
                <Modal open={open} size="m" customHeight="70dvh" title={t('detail.noclip.notice.title')}
                    icon={<AnnouncementIcon aria-hidden="true" />} iconScale={0.8}
                    onChange={setOpen} onAfterClose={() => setNotice(null)}>
                    <div className={styles.previewNotice} inert={!open}>
                        <p className={modalStyles.modalCopy}>
                            {t(`detail.noclip.notice.${notice}`)}
                            {notice !== 'connected' && <span className="keyword">{t('detail.noclip.notice.wifi')}</span>}
                        </p>
                        <p className={modalStyles.modalCopy}>{t('detail.noclip.notice.compatibility')}</p>
                        <p className={modalStyles.modalCopy}>{t('detail.noclip.notice.device')}</p>
                        <div>
                            <EntryButton label={t('detail.noclip.notice.continue')} onClick={() => proceed(false)} />
                            <EntryButton className={styles.rememberPreview}
                                label={t('detail.noclip.notice.remember')} onClick={() => proceed(true)} />
                        </div>
                    </div>
                </Modal>
            )}
            {available && import.meta.env.DEV && (
                <div className={styles.detailAction} data-act='route'>
                    <a
                        href={previewLink(pointId, { planRoute: 'nearest' })}
                        target='_blank'
                        rel='noreferrer'
                    >
                        Route from nearest teleport
                    </a>
                </div>
            )}
        </>
    );
}
