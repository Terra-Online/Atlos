import { useEffect, useState, type ReactNode } from 'react';
import { useTranslateUI } from '@/locale';
import { SUBREGION_TO_REGION_MAP } from '@/services/routing/protocol';
import { loadCatalog, previewLink } from '@/services/noclip/client';
import { openPreview } from '@/services/noclip/preview';
import type { Catalog } from '@/services/noclip/types';
import styles from './detail.module.scss';

export default function NoclipPreview({ pointId, regionKey, children }: {
    pointId: string;
    regionKey: string;
    children?: ReactNode;
}) {
    const t = useTranslateUI();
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
                if (openPreview(pointId)) event.preventDefault();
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
