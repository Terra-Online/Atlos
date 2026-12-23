import { useEffect, useState } from 'react';
import { useTranslateUI } from '@/locale';
import { hasLayerPreview, layerPreviewUrl, type MapScope } from '@/services/routing/mapView';
import { findLayerPointLevel } from '../../../apps/layers/src/model/region';
import NoclipPreview from './NoclipPreview';

export default function LayerPreview({ regionKey, subregionKey, pointId, onOpen }: {
    regionKey: string;
    subregionKey: string;
    pointId: string;
    onOpen?: (scope: MapScope) => void;
}) {
    const t = useTranslateUI();
    const [available, setAvailable] = useState<string>();
    const canOpen = Boolean(onOpen) && hasLayerPreview(regionKey);
    useEffect(() => {
        if (!canOpen) return;
        const abort = new AbortController();
        void findLayerPointLevel({ regionKey, subregionKey, pointId }, abort.signal).then((level) => {
            if (!abort.signal.aborted) setAvailable(level ? pointId : undefined);
        }).catch(() => {
            if (!abort.signal.aborted) setAvailable(undefined);
        });
        return () => abort.abort();
    }, [regionKey, subregionKey, pointId, canOpen]);

    const scope = { regionKey, subregionKey, pointId };
    const link = onOpen && available === pointId ? layerPreviewUrl(scope, window.location) : null;
    const external = link && link.origin !== window.location.origin;
    return (
        <NoclipPreview pointId={pointId} regionKey={regionKey}>
            {onOpen && link && (
                <a
                    href={link.href}
                    target={external ? '_blank' : undefined}
                    rel={external ? 'noopener' : undefined}
                    onClick={external ? undefined : (event) => {
                        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                        event.preventDefault();
                        onOpen(scope);
                    }}
                >
                    {t('detail.noclip.layers')}
                </a>
            )}
        </NoclipPreview>
    );
}
