import { useId, useMemo, type CSSProperties } from 'react';
import classNames from 'classnames';
import { useLocale, useTranslateGame } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { RubyText } from '@/locale/RubyText';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { useDevice } from '@/platform/device';
import { useMobileDrawerSnapIndex } from '@/store/uiPrefs';
import { connectionKinds, localName, visibleConnections, type FacilityKind, type Region } from './region';
import { worldElevation, type WorldMode, type WorldRegion } from './world';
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
    zipline: 'markerType.key.zipline_pylon',
};

export function LayerLegend({ region, floor, playingMechanisms, onPlayMechanisms, showLandmarks, onShowLandmarks,
    onWorld, hidden, onToggleFacility, overview }: {
    region: Region; floor: number | null;
    playingMechanisms: boolean; onPlayMechanisms: (playing: boolean) => void;
    showLandmarks: boolean; onShowLandmarks: (show: boolean) => void;
    onWorld: () => void;
    hidden: ReadonlySet<FacilityKind>;
    onToggleFacility: (kind: FacilityKind) => void;
    overview: {
        open: boolean; mode: WorldMode; busy: boolean; normalized: boolean; regions: WorldRegion[];
        hovered?: string; onMode: (mode: WorldMode) => void; onNormalize: (value: boolean) => void;
    };
}) {
    const expansionId = useId();
    const { isMobile } = useDevice();
    const drawerSnap = useMobileDrawerSnapIndex();
    const locale = useLocale();
    const tGame = useTranslateGame();
    const [elevationLabel, trackLabel, landmarkLabel, playLabel, waterLiftLabel, bridgeLabel] = legendLabels[locale];
    const [overviewLabel, dialLabel, meshLabel, backLabel, , normalizeLabel] = worldLabels[locale];
    const overviewRegions = overview.open && overview.regions.length ? overview.regions : undefined;
    const dialOpen = overview.open && overview.mode === 'dial';
    const { legendKinds, mushroomTracks, showMechanisms } = useMemo(() => {
        const tierById = new Map(region.floors.map(({ id, number }) => [id, number]));
        const connections = overviewRegions
            ? overviewRegions.flatMap((item) => item.connections ?? [])
            : visibleConnections(region.connections, floor, tierById);
        const visible = new Set(connections.map(({ kind }) => kind));
        return {
            legendKinds: connectionKinds.filter((kind) => visible.has(kind)),
            mushroomTracks: connections.some(({ kind, positions }) => kind === 'launch' && positions.length === 2),
            showMechanisms: overviewRegions ? overviewRegions.some((item) => Boolean(item.mechanismPaths?.length))
                : region.mechanisms?.some((item) => floor === null || item.floors.some((id) => tierById.get(id) === floor)),
        };
    }, [region, floor, overviewRegions]);
    const localElevation = overview.mode === 'mesh' && !overview.normalized &&
        (overviewRegions?.find(({ subregion }) => subregion === (overview.hovered ?? region.subregion)) ?? overviewRegions?.[0]);
    const elevation = localElevation ? localElevation.elevation : overviewRegions ? worldElevation(overviewRegions) : region.elevation;
    const areaName = localElevation ? localName(localElevation.names, locale).trim() : '';
    const legendItems = legendKinds.map((kind) => ({ kind,
        label: kind === 'waterLift' ? waterLiftLabel : kind === 'bridge' ? bridgeLabel : tGame(legendGameKeys[kind]),
    }));
    const hasLandmarks = Boolean(region.landmark || region.mechanisms?.some(({ kind }) => kind === 'wheel'));
    const showsPlayback = showMechanisms || Boolean(region.landmark?.rotors?.length && showLandmarks);
    const connectionsText = legendItems.filter(({ kind }) => kind !== 'waterLift' && kind !== 'bridge').map(({ label }) => label).join('');
    const labelText = elevationLabel + elevation.join(' m ') + ' m' + (showMechanisms ? trackLabel : '') +
        (showsPlayback ? playLabel : '') +
        (hasLandmarks ? landmarkLabel : '') + (legendKinds.includes('waterLift') ? waterLiftLabel : '') +
        (legendKinds.includes('bridge') ? bridgeLabel : '') + overviewLabel + backLabel + dialLabel + meshLabel + normalizeLabel;
    const fontOwner = useFontRegion(useMemo(() => {
        const face = locale === 'ja-JP' ? 'm' : 'h';
        return [
            { faces: [face, 'r'], text: connectionsText + rubyFontText(areaName), localized: 'game' },
            { faces: [face], text: labelText, localized: 'ui' },
        ];
    }, [locale, connectionsText, labelText, areaName]));

    if (isMobile && drawerSnap) return null;
    return <div ref={fontOwner} className={classNames(styles.legendStack, isMobile && styles.mobileLegend)}
        data-overview-open={overview.open || undefined}>
        <aside className={styles.legend}>
            {(legendItems.length > 0 || showMechanisms) && <ul>
                {legendItems.map(({ kind, label }) => <li key={kind} data-kind={kind}
                    style={kind === 'bridge' ? undefined : { '--facility-color': facilityStyle[kind].color } as CSSProperties}>
                    <button type="button" className={styles.facilityToggle} aria-pressed={!hidden.has(kind)}
                        disabled={dialOpen} onClick={() => onToggleFacility(kind)}>
                        {kind === 'bridge' ? <span className={styles.bridgeSwatch} aria-hidden="true" /> :
                            <span className={styles.legendSwatch} aria-hidden="true"
                                data-dashed={kind === 'zipline' || kind === 'jumpMachine' || (kind === 'launch' && mushroomTracks) || undefined}
                                data-point-only={kind === 'launch' && !mushroomTracks || undefined}>
                                <i data-shape={facilityStyle[kind].shape} />
                            </span>}
                        {label}
                    </button>
                </li>)}
                {showMechanisms && <li data-kind="mechanism">
                    <button type="button" className={styles.facilityToggle} aria-pressed={!hidden.has('mechanism')}
                        disabled={dialOpen} onClick={() => onToggleFacility('mechanism')}>
                        <span className={classNames(styles.legendSwatch, styles.mechanismSwatch)} aria-hidden="true" data-dashed="true" />
                        {trackLabel}
                    </button>
                </li>}
            </ul>}
            <div className={styles.elevationKey}>
                <div className={styles.elevationRamp} style={{ backgroundImage: elevationGradient }} />
                <div className={styles.elevationRange}>
                    <span className={styles.elevationValue}>{elevation[0]} m</span>
                    <span title={areaName ? elevationLabel : undefined}>
                        {areaName ? <RubyText text={areaName} /> : elevationLabel}
                    </span>
                    <span className={styles.elevationValue}>{elevation[1]} m</span>
                </div>
            </div>
        </aside>
        <div>
            <div className={styles.legendControls}>
                {!overview.open && hasLandmarks && <button type="button" aria-pressed={showLandmarks} onClick={() => onShowLandmarks(!showLandmarks)}>
                    {landmarkLabel}
                </button>}
                {!overview.open && showsPlayback &&
                    <button type="button" aria-pressed={playingMechanisms} onClick={() => onPlayMechanisms(!playingMechanisms)}>
                        {playLabel}
                    </button>}
                <button type="button" onClick={onWorld} data-world-open={!overview.open || undefined}
                    data-world-back={overview.open || undefined} aria-expanded={overview.open} aria-controls={expansionId}>
                    {overview.open ? backLabel : overviewLabel}
                </button>
            </div>
            <div className={styles.worldControls} id={expansionId} data-world-controls={overview.open || undefined}
                inert={!overview.open}>
                <div>
                    <div className={styles.legendControls} role="group" aria-label={overviewLabel}>
                        <button type="button" aria-pressed={overview.mode === 'dial'} disabled={overview.busy}
                            onClick={() => overview.onMode('dial')} data-world-mode="dial">{dialLabel}</button>
                        <button type="button" aria-pressed={overview.mode === 'mesh'} disabled={overview.busy}
                            onClick={() => overview.onMode('mesh')} data-world-mode="mesh">{meshLabel}</button>
                        <button type="button" aria-pressed={overview.mode === 'mesh' && overview.normalized}
                            disabled={overview.busy || overview.mode !== 'mesh' || !overviewRegions}
                            onClick={() => overview.onNormalize(!overview.normalized)} data-world-normalize>{normalizeLabel}</button>
                    </div>
                </div>
            </div>
        </div>
    </div>;
}
