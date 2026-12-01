import { useEffect, useState } from 'react';
import { useTranslateUI } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { enabled, loadCatalog, previewLink } from '@/services/noclip/client';
import { openPreview } from '@/services/noclip/preview';
import type { Catalog } from '@/services/noclip/types';
import styles from './detail.module.scss';

export default function NoclipPreview({ pointId }: { pointId: string }) {
    const t = useTranslateUI();
    const [catalog, setCatalog] = useState<Catalog | null>(null);
    const titleFont = useFontRegion([{ faces: ['b'], text: '', uiGroup: 'detail.noclip.title' }]);
    const actionFont = useFontRegion([{ faces: ['h', 'r'], text: '', uiGroup: 'detail.noclip.open' }]);
    useEffect(() => {
        let live = true;
        if (enabled)
            void loadCatalog()
                .then((value) => {
                    if (live) setCatalog(value);
                })
                .catch(() => {
                    if (live) setCatalog(null);
                });
        return () => {
            live = false;
        };
    }, [pointId]);
    if (!enabled || !catalog?.pointIndex[pointId]) return null;
    return (
        <>
            <div
                ref={titleFont}
                className={styles.detailDivider}
                data-label={t('detail.noclip.title')}
            />
            <div ref={actionFont} className={styles.detailAction} data-act='preview'>
                <a
                    href={previewLink(pointId)}
                    target='_blank'
                    onClick={(event) => {
                        if (openPreview(pointId)) event.preventDefault();
                    }}
                >
                    {t('detail.noclip.open')}
                </a>
            </div>
            {import.meta.env.DEV && (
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
