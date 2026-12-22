import { useEffect, useState, type ReactNode } from 'react';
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
let seenInMemory = false;

function firstNotice() {
    try {
        if (sessionStorage.getItem(noticeKey)) return null;
        sessionStorage.setItem(noticeKey, '1');
    } catch {
        if (seenInMemory) return null;
        seenInMemory = true;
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
    const [notice, setNotice] = useState<ReturnType<typeof firstNotice>>(null);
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
    const link = available && (
        <a
            href={previewLink(pointId)}
            target='_blank'
            onClick={(event) => {
                const message = firstNotice();
                if (message) {
                    event.preventDefault();
                    setNotice(message);
                } else if (openPreview(pointId)) event.preventDefault();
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
                <Modal open size="m" customHeight="70dvh" title={t('detail.noclip.notice.title')}
                    icon={<AnnouncementIcon aria-hidden="true" />} iconScale={0.8}
                    onClose={() => setNotice(null)}>
                    <div className={styles.previewNotice}>
                        <p className={modalStyles.modalCopy}>{t(`detail.noclip.notice.${notice}`)}</p>
                        <p className={modalStyles.modalCopy}>{t('detail.noclip.notice.compatibility')}</p>
                        <p className={modalStyles.modalCopy}>{t('detail.noclip.notice.device')}</p>
                        <div>
                            <EntryButton label={t('detail.noclip.notice.cancel')} onClick={() => setNotice(null)} />
                            <EntryButton label={t('detail.noclip.notice.continue')} onClick={() => {
                                // Open on this click to preserve browser popup activation.
                                if (!openPreview(pointId)) window.location.assign(previewLink(pointId));
                                setNotice(null);
                            }} />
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
