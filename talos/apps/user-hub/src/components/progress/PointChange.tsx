import { useEffect, useState } from 'react';
import { findMarkerById, type IMarkerData } from '@main/data/marker';
import { useTranslateGame } from '@main/locale';
import { getSubregionLabel } from '@main/services/map/subregionLabel';
import { generatePointShareUrl } from '@main/services/routing/share';
import { useTranslateUI } from '@hub/locale';
import styles from './progress.module.scss';

export type Change = { id: string; added: boolean };
export default function PointChange({ change }: { change: Change }) {
    const game = useTranslateGame();
    const t = useTranslateUI();
    const [missing, setMissing] = useState(false);
    const [marker, setMarker] = useState<IMarkerData | null>(null);
    useEffect(() => {
        let active = true;
        void findMarkerById(change.id)
            .then((result) => {
                if (active) {
                    setMarker(result);
                    setMissing(!result);
                }
            })
            .catch(() => {
                if (active) setMissing(true);
            });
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
                <>
                    <span className={styles.place}>
                        {game(`markerType.key.${marker.type}`) || marker.type}
                        <small>
                            {getSubregionLabel(marker.subregId, game)}
                        </small>
                    </span>
                    <a
                        className={styles.mapLink}
                        href={generatePointShareUrl(marker)}
                        target='_blank'
                        rel='noopener noreferrer'
                    >
                        {t('userHub.progress.view')}
                    </a>
                </>
            ) : (
                <span>
                    {t(
                        missing
                            ? 'userHub.progress.unavailable'
                            : 'common.loading',
                    )}
                </span>
            )}
        </div>
    );
}
