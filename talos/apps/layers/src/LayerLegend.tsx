import { useMemo, type CSSProperties } from 'react';
import classNames from 'classnames';
import { useLocale, useTranslateGame } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { useDevice } from '@/platform/device';
import { useMobileDrawerSnapIndex } from '@/store/uiPrefs';
import { connectionKinds, visibleConnections, type Region } from './region';
import { elevationGradient } from './elevation';
import { facilityStyle } from './facilityStyle';
import { legendLabels } from './legendLabels';
import { worldLabels } from './worldLabels';
import styles from './layers.module.scss';

const legendGameKeys = {
    rope: 'markerType.key.rope',
    lift: 'markerType.key.elevator',
    launch: 'markerType.key.boing_mushroom',
    jumpMachine: 'markerType.key.bounce_device',
};

export function LayerLegend({ region, floor, playingMechanisms, onPlayMechanisms, showLandmarks, onShowLandmarks, onWorld }: {
    region: Region; floor: number | null;
    playingMechanisms: boolean; onPlayMechanisms: (playing: boolean) => void;
    showLandmarks: boolean; onShowLandmarks: (show: boolean) => void;
    onWorld: () => void;
}) {
    const { isMobile } = useDevice();
    const drawerSnap = useMobileDrawerSnapIndex();
    const locale = useLocale();
    const tGame = useTranslateGame();
    const [elevationLabel, trackLabel, landmarkLabel, playLabel, waterLiftLabel, bridgeLabel] = legendLabels[locale];
    const [overview] = worldLabels[locale];
    const { legendKinds, mushroomTracks, showMechanisms } = useMemo(() => {
        const tierById = new Map(region.floors.map(({ id, number }) => [id, number]));
        const connections = visibleConnections(region.connections, floor, tierById);
        const visible = new Set(connections.map(({ kind }) => kind));
        return {
            legendKinds: connectionKinds.filter((kind) => visible.has(kind)),
            mushroomTracks: connections.some(({ kind, positions }) => kind === 'launch' && positions.length === 2),
            showMechanisms: region.mechanisms?.some((item) => floor === null ||
                item.floors.some((id) => tierById.get(id) === floor)),
        };
    }, [region, floor]);
    const legendItems = legendKinds.map((kind) => ({ kind,
        label: kind === 'waterLift' ? waterLiftLabel : kind === 'bridge' ? bridgeLabel : tGame(legendGameKeys[kind]),
    }));
    const showsPlayback = showMechanisms || Boolean(region.landmark?.rotors?.length && showLandmarks);
    const connectionsText = legendItems.filter(({ kind }) => kind !== 'waterLift' && kind !== 'bridge').map(({ label }) => label).join('');
    const labelText = elevationLabel + region.elevation.join(' m ') + ' m' + (showMechanisms ? trackLabel : '') +
        (showsPlayback ? playLabel : '') +
        (region.landmark ? landmarkLabel : '') + (legendKinds.includes('waterLift') ? waterLiftLabel : '') +
        (legendKinds.includes('bridge') ? bridgeLabel : '') + overview;
    const fontOwner = useFontRegion(useMemo(() => {
        const face = locale === 'ja-JP' ? 'm' : 'h';
        return [
            { faces: [face], text: connectionsText, localized: 'game' },
            { faces: [face], text: labelText, localized: 'ui' },
        ];
    }, [locale, connectionsText, labelText]));

    if (isMobile && drawerSnap) return null;
    return <div ref={fontOwner} className={classNames(styles.legendStack, isMobile && styles.mobileLegend)}>
        <aside className={styles.legend}>
            {(legendItems.length > 0 || showMechanisms) && <ul>
                {legendItems.map(({ kind, label }) => <li key={kind} data-kind={kind}
                    style={{ '--facility-color': facilityStyle[kind].color } as CSSProperties}>
                    <span className={styles.legendSwatch} aria-hidden="true"
                        data-dashed={kind === 'jumpMachine' || (kind === 'launch' && mushroomTracks) || undefined}
                        data-point-only={kind === 'launch' && !mushroomTracks || undefined}>
                        <i data-shape={facilityStyle[kind].shape} />
                    </span>
                    {label}
                </li>)}
                {showMechanisms && <li>
                    <span className={classNames(styles.legendSwatch, styles.mechanismSwatch)} aria-hidden="true" data-dashed="true" />
                    {trackLabel}
                </li>}
            </ul>}
            <div className={styles.elevationKey}>
                <div className={styles.elevationRamp} style={{ backgroundImage: elevationGradient }} />
                <div className={styles.elevationRange}>
                    <span className={styles.elevationValue}>{region.elevation[0]} m</span>
                    <span>{elevationLabel}</span>
                    <span className={styles.elevationValue}>{region.elevation[1]} m</span>
                </div>
            </div>
        </aside>
        <div className={styles.legendControls}>
            {region.landmark && <button type="button" aria-pressed={showLandmarks} onClick={() => onShowLandmarks(!showLandmarks)}>
                {landmarkLabel}
            </button>}
            {showsPlayback &&
                <button type="button" aria-pressed={playingMechanisms} onClick={() => onPlayMechanisms(!playingMechanisms)}>
                    {playLabel}
                </button>}
            <button type="button" onClick={onWorld} data-world-open>{overview}</button>
        </div>
    </div>;
}
