import { useMemo, type CSSProperties } from 'react';
import classNames from 'classnames';
import { useLocale, useTranslateGame } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { useDevice } from '@/platform/device';
import { useMobileDrawerSnapIndex } from '@/store/uiPrefs';
import { connectionKinds, visibleConnections, type Region } from './region';
import { elevationGradient } from './elevation';
import { facilityStyle } from './facilityStyle';
import styles from './layers.module.scss';

const legendGameKeys = {
    rope: 'markerType.key.rope',
    lift: 'markerType.key.elevator',
    launch: 'markerType.key.boing_mushroom',
    jumpMachine: 'markerType.key.bounce_device',
};
const elevationLabels: Partial<Record<string, string>> = {
    'zh-CN': '海拔', 'zh-HK': '海拔', 'zh-TW': '海拔', 'ja-JP': '標高',
};
const mechanismLabels: Partial<Record<string, [string, string]>> = {
    'zh-CN': ['机关轨迹', '播放运动'],
    'zh-HK': ['機關軌跡', '播放運動'],
    'zh-TW': ['機關軌跡', '播放運動'],
    'ja-JP': ['仕掛けの軌道', '動きを再生'],
};

export function LayerLegend({ region, floor, playingMechanisms, onPlayMechanisms }: {
    region: Region; floor: number | null;
    playingMechanisms: boolean; onPlayMechanisms: (playing: boolean) => void;
}) {
    const { isMobile } = useDevice();
    const drawerSnap = useMobileDrawerSnapIndex();
    const locale = useLocale();
    const tGame = useTranslateGame();
    const elevationLabel = elevationLabels[locale] ?? 'Elevation';
    const [trackLabel, playLabel] = mechanismLabels[locale] ?? ['Mechanism paths', 'Play motion'];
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
    const legendItems = legendKinds.map((kind) => ({ kind, label: tGame(legendGameKeys[kind]) }));
    const text = legendItems.map(({ label }) => label).join('') +
        elevationLabel + region.elevation.join(' m ') + ' m' + (showMechanisms ? trackLabel + playLabel : '');
    const fontOwner = useFontRegion(useMemo(() => [
        { faces: locale === 'ja-JP' ? ['m'] : ['h'], text, localized: 'game' },
    ], [locale, text]));

    if (isMobile && drawerSnap) return null;
    return <aside ref={fontOwner}
        className={classNames(styles.legend, isMobile && styles.mobileLegend)}>
        {legendItems.length > 0 && <ul>
            {legendItems.map(({ kind, label }) => <li key={kind} data-kind={kind}
                style={{ '--facility-color': facilityStyle[kind].color } as CSSProperties}>
                <span className={styles.legendSwatch} aria-hidden="true"
                    data-dashed={kind === 'jumpMachine' || (kind === 'launch' && mushroomTracks) || undefined}
                    data-point-only={kind === 'launch' && !mushroomTracks || undefined}>
                    <i data-shape={facilityStyle[kind].shape} />
                </span>
                {label}
            </li>)}
        </ul>}
        {showMechanisms && <div className={styles.mechanismKey}>
            <span>{trackLabel}</span>
            <button type="button" aria-pressed={playingMechanisms} onClick={() => onPlayMechanisms(!playingMechanisms)}>
                {playLabel}
            </button>
        </div>}
        <div className={styles.elevationKey}>
            <div className={styles.elevationRamp} style={{ backgroundImage: elevationGradient }} />
            <div className={styles.elevationRange}>
                <span className={styles.elevationValue}>{region.elevation[0]} m</span>
                <span>{elevationLabel}</span>
                <span className={styles.elevationValue}>{region.elevation[1]} m</span>
            </div>
        </div>
    </aside>;
}
