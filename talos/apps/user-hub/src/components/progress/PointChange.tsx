import { useEffect, useState } from 'react';
import { findMarkerById, type IMarkerData } from '@main/data/marker';
import { useTranslateGame } from '@main/locale';
import { getSubregionLabel } from '@main/services/map/subregionLabel';
import { generatePointShareUrl } from '@main/services/routing/share';
import styles from './progress.module.scss';

export type Change = { id: string; added: boolean };
export default function PointChange({ change }: { change: Change }) {
    const game = useTranslateGame();
    const [marker, setMarker] = useState<IMarkerData | null>(null);
    useEffect(() => {
        let active = true;
        void findMarkerById(change.id)
            .then((result) => {
                if (active) setMarker(result);
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, [change.id]);
    return (
        <div
            className={styles.change}
            data-kind={change.added ? 'add' : 'remove'}
        >
            <strong>{change.added ? '+' : '−'}</strong>
            {marker ? (
                <a
                    href={generatePointShareUrl(marker)}
                    target='_blank'
                    rel='noopener noreferrer'
                >
                    {game(`markerType.key.${marker.type}`) || marker.type}
                    <small>{getSubregionLabel(marker.subregId, game)}</small>
                </a>
            ) : (
                <span />
            )}
            <span>{change.id}</span>
        </div>
    );
}
