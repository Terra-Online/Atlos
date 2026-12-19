import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslateUI } from '@/locale';
import { hasLayerPreview, layerPreviewUrl, type MapScope } from '@/services/routing/mapView';
import { findLayerPointLevel } from '../../../apps/layers/src/model/region';
import styles from './detail.module.scss';

export default function LayerPreview({ regionKey, subregionKey, pointId, onOpen, children }: {
    regionKey: string;
    subregionKey: string;
    pointId: string;
    onOpen: (scope: MapScope) => void;
    children?: ReactNode;
}) {
    const t = useTranslateUI();
    const [available, setAvailable] = useState<string>();
    useEffect(() => {
        if (!hasLayerPreview(regionKey)) return;
        const abort = new AbortController();
        void findLayerPointLevel({ regionKey, subregionKey, pointId }, abort.signal).then((level) => {
            if (!abort.signal.aborted) setAvailable(level ? pointId : undefined);
        }).catch(() => {
            if (!abort.signal.aborted) setAvailable(undefined);
        });
        return () => abort.abort();
    }, [regionKey, subregionKey, pointId]);

    if (!hasLayerPreview(regionKey) || available !== pointId) return null;
    const scope = { regionKey, subregionKey, pointId };
    return (
        <>
            <div className={styles.detailDivider} data-label={t('detail.noclip.title')} />
            <div className={styles.detailAction} data-act="preview">
                <a href={layerPreviewUrl(scope, window.location).href} onClick={(event) => {
                    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onOpen(scope);
                }}>
                    {t('detail.noclip.layers')}
                </a>
                {children}
            </div>
        </>
    );
}
