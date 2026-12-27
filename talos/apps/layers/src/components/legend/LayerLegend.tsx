import { useEffect, useMemo, useRef, useState, type CSSProperties,
    type KeyboardEvent, type PointerEvent } from 'react';
import { MathUtils } from 'three';
import classNames from 'classnames';
import SegmentedControl from '@/component/segmentedControl/SegmentedControl';
import { useLocale, useTranslateGame } from '@/locale';
import { useFontRegion } from '@/locale/useFontRegion';
import { RubyText } from '@/locale/RubyText';
import { rubyFontText } from '@/lib/i18n/ruby.js';
import { connectionKinds, localName, visibleConnections, type FacilityKind, type Region } from '../../model/region';
import { worldElevation, type WorldMode, type WorldRegion } from '../../model/world';
import { elevationGradient } from '../../model/elevation';
import { computeElevationPresets, elevationMatchesConnection, elevationMatchesMechanism, resolveElevationSlice, type ElevationSlice } from '../../model/elevationCursor';
import { facilityStyle } from '../../model/facilityStyle';
import { legendLabels } from './legendLabels';
import { worldLabels } from '../worldCanvas/worldLabels';
import styles from './layerLegend.module.scss';

const legendGameKeys = {
    rope: 'markerType.key.rope',
    lift: 'markerType.key.elevator',
    launch: 'markerType.key.boing_mushroom',
    jumpMachine: 'markerType.key.bounce_device',
    zipline: 'markerType.key.zipline_pylon',
};

export type PreviewMode = 'region' | WorldMode;
const previewModes: readonly PreviewMode[] = ['region', 'mesh', 'dial'];

interface ElevationCursor {
    value: number | null;
    onChange: (elevation: number | null) => void;
    onSelectFloor: (floor: number | null) => void;
}

interface Scrub {
    id: number;
    fromCursor: boolean;
    x: number;
    y: number;
    offset: number;
    moved: boolean;
    last: number | null;
}

interface CursorGhost {
    left: number;
    zIndex: number;
    bandLeft: number;
    bandRight: number;
}

function CursorTag({ tall = false }: { tall?: boolean }) {
    const height = tall ? 17 : 15;
    const shoulder = tall ? 13.45 : 11.45;
    const tip = tall ? 16.15 : 14.15;
    return <svg viewBox={`0 0 10 ${height}`} aria-hidden="true">
        <polygon points={`0.65,0.65 9.35,0.65 9.35,${shoulder} 5,${tip} 0.65,${shoulder}`} />
    </svg>;
}

function ElevationTrack({ region, floor, cursor, slice, label, locale }: {
    region: Region; floor: number | null; cursor: ElevationCursor; slice: ElevationSlice | null; label: string; locale: string;
}) {
    const presets = useMemo(() => computeElevationPresets(region), [region]);
    const track = useRef<HTMLDivElement>(null);
    const scrub = useRef<Scrub>(null);
    const lastSlice = useRef<CursorGhost | null>(null);
    const [scrubbing, setScrubbing] = useState(false);
    const [exiting, setExiting] = useState<CursorGhost | null>(null);
    const [width, setWidth] = useState(280);
    const [min, max] = region.elevation;
    const span = max - min;
    const normalized = (value: number) => span ? MathUtils.clamp((value - min) / span, 0, 1) : 0.5;
    const position = slice ? normalized(slice.elevation) : 0;
    const readout = slice ? `${Math.round(slice.elevation)} m` : null;

    useEffect(() => {
        if (!track.current || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
        observer.observe(track.current);
        return () => observer.disconnect();
    }, []);

    // Keep presets on one baseline at their true elevations; only nudge near-identical elevations so both stay clickable.
    const gap = presets.length > 1 ? Math.min(1 / presets.length, 4 / Math.max(1, width)) : 0;
    const positions = presets.map((preset, i) =>
        MathUtils.clamp(preset.position, i * gap, 1 - (presets.length - 1 - i) * gap));
    for (let i = 1; i < positions.length; i++) positions[i] = Math.max(positions[i], positions[i - 1] + gap);
    const zIndexes = new Map<string, number>();
    [
        ...presets.map((preset) => ({ key: `preset:${preset.tier}`, elevation: preset.elevation, free: 0, tier: preset.tier })),
        ...(slice ? [{ key: 'free', elevation: slice.elevation, free: 1, tier: 0 }] : []),
    ]
        .sort((a, b) => a.elevation - b.elevation || a.free - b.free || a.tier - b.tier)
        .forEach((item, index) => zIndexes.set(item.key, index + 1));

    const activeSlice = Boolean(slice);
    if (slice) {
        lastSlice.current = {
            left: position * 100,
            zIndex: zIndexes.get('free') ?? 1,
            bandLeft: normalized(slice.min) * 100,
            bandRight: (1 - normalized(slice.max)) * 100,
        };
    }
    useEffect(() => {
        if (activeSlice) {
            setExiting(null);
            return;
        }
        const previous = lastSlice.current;
        if (!previous) return;
        lastSlice.current = null;
        setExiting(previous);
        const timer = window.setTimeout(() => setExiting(null), 210);
        return () => window.clearTimeout(timer);
    }, [activeSlice]);

    const changeAt = (x: number, drag: Scrub) => {
        const rect = track.current?.getBoundingClientRect();
        if (!rect?.width) return;
        const elevation = min + MathUtils.clamp((x - rect.left - drag.offset) * (span / rect.width), 0, span);
        if (elevation === drag.last) return;
        drag.last = elevation;
        cursor.onChange(elevation);
    };
    const start = (event: PointerEvent<HTMLDivElement>, fromCursor: boolean) => {
        if (event.button !== 0 || scrub.current) return;
        const rect = track.current?.getBoundingClientRect();
        if (!rect?.width) return;
        const { pointerId: id, clientX: x, clientY: y } = event;
        const offset = fromCursor ? x - rect.left - position * rect.width : 0;
        const drag = { id, fromCursor, x, y, offset, moved: false, last: slice?.elevation ?? null };
        scrub.current = drag;
        if (!fromCursor) {
            track.current?.focus({ preventScroll: true });
            changeAt(x, drag);
        }
        event.currentTarget.setPointerCapture?.(id);
    };
    const move = (event: PointerEvent<HTMLDivElement>) => {
        const drag = scrub.current;
        if (!drag || drag.id !== event.pointerId) return;
        if (!drag.moved) {
            const slop = drag.fromCursor ? 5 : 3;
            if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= slop) return;
            drag.moved = true;
            setScrubbing(true);
        }
        changeAt(event.clientX, drag);
    };
    const reset = (event: PointerEvent<HTMLDivElement>) => {
        if (scrub.current?.id !== event.pointerId) return;
        scrub.current = null;
        setScrubbing(false);
    };
    const clear = () => {
        track.current?.focus({ preventScroll: true });
        cursor.onChange(null);
    };
    const end = (event: PointerEvent<HTMLDivElement>) => {
        const drag = scrub.current;
        if (!drag || drag.id !== event.pointerId) return;
        const slop = drag.fromCursor ? 5 : 3;
        const moved = drag.moved || Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > slop;
        if (drag.fromCursor && !moved) clear();
        else if (moved) changeAt(event.clientX, drag);
        reset(event);
    };
    const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        const value = slice?.elevation;
        if (event.key === 'Escape' && value !== undefined) clear();
        else if (event.target !== track.current) return;
        else {
            const step = Math.max(1, span / 100);
            const current = value ?? min;
            switch (event.key) {
                case 'ArrowLeft': cursor.onChange(Math.max(min, current - step)); break;
                case 'ArrowRight': cursor.onChange(Math.min(max, current + step)); break;
                case 'Home': cursor.onChange(min); break;
                case 'End': cursor.onChange(max); break;
                case 'Enter': case ' ': cursor.onChange(value === undefined ? (min + max) / 2 : null); break;
                default: return;
            }
        }
        event.preventDefault();
    };

    return <div className={styles.elevationKey} data-interactive>
        <div className={styles.elevationControl}
            data-scrubbing={scrubbing || undefined}
            onPointerDown={(event) => {
                const target = event.target as Element;
                if (target.closest('[data-elevation-preset]')) return;
                const fromCursor = Boolean(target.closest('[data-elevation-cursor]'));
                start(event, fromCursor);
            }}
            onPointerMove={move} onPointerUp={end} onPointerCancel={reset} onLostPointerCapture={reset} onKeyDown={keyDown}>
            <div ref={track} className={styles.elevationRamp}
                role="slider" tabIndex={0} aria-label={label} aria-valuemin={min} aria-valuemax={max}
                aria-valuenow={slice?.elevation ?? min} aria-valuetext={readout ?? undefined}>
                <span className={styles.elevationBar} style={{ backgroundImage: elevationGradient }} aria-hidden="true" />
                {slice && <span className={styles.elevationBand} aria-hidden="true"
                    style={{ left: `${normalized(slice.min) * 100}%`, right: `${(1 - normalized(slice.max)) * 100}%` }} />}
                {!slice && exiting && <span className={styles.elevationBandExit} aria-hidden="true"
                    style={{ left: `${exiting.bandLeft}%`, right: `${exiting.bandRight}%` }} />}
            </div>
            {presets.map((preset, i) => {
                const names = Array.from(new Set(preset.names.map((name) => localName(name, locale)).filter(Boolean)));
                const title = names.length ? `${preset.label} · ${names.join(' / ')}` : preset.label;
                return <button key={preset.tier} type="button" className={styles.elevationPreset} data-elevation-preset
                    style={{ left: `${positions[i] * 100}%`, zIndex: zIndexes.get(`preset:${preset.tier}`) }}
                    title={title} aria-label={title} aria-pressed={floor === preset.tier}
                    onClick={() => cursor.onSelectFloor(floor === preset.tier ? null : preset.tier)}>
                    <CursorTag />
                </button>;
            })}
            {slice && <button type="button" className={styles.elevationCursor} data-elevation-cursor
                style={{ left: `${position * 100}%`, zIndex: zIndexes.get('free') }}
                title={readout ?? undefined} aria-label={`${label} · ${readout}`}
                onClick={(event) => { if (event.detail === 0) clear(); }}>
                <CursorTag tall />
            </button>}
            {!slice && exiting && <span className={styles.elevationCursorExit} aria-hidden="true"
                style={{ left: `${exiting.left}%`, zIndex: exiting.zIndex }}>
                <CursorTag tall />
            </span>}
        </div>
        <div className={styles.elevationRange}>
            <span className={styles.elevationValue}>{min} m</span>
            {readout ? <output title={label} className={styles.elevationReadout}>{readout}</output> : <span>{label}</span>}
            <span className={styles.elevationValue}>{max} m</span>
        </div>
    </div>;
}

// An overview can use just the manifest. Only a live elevation cursor needs decoded terrain.
type LegendSource = { region: Region; elevationCursor: ElevationCursor }
    | { region: Omit<Region, 'batches'>; elevationCursor?: undefined };

export function LayerLegend({ region, floor, compact, playingMechanisms, onPlayMechanisms, showLandmarks, onShowLandmarks,
    mode, onMode, pendingMode, onDialIntent, hidden, onToggleFacility, overview, elevationCursor }: LegendSource & {
    floor: number | null; compact: boolean;
    playingMechanisms: boolean; onPlayMechanisms: (playing: boolean) => void;
    showLandmarks: boolean; onShowLandmarks: (show: boolean) => void;
    mode: PreviewMode; onMode: (mode: PreviewMode) => void; pendingMode?: PreviewMode;
    onDialIntent?: () => void;
    hidden: ReadonlySet<FacilityKind>;
    onToggleFacility: (kind: FacilityKind) => void;
    overview: {
        busy: boolean; normalized: boolean; regions: WorldRegion[];
        hovered?: string; onNormalize: (value: boolean) => void;
    };
}) {
    const locale = useLocale();
    const tGame = useTranslateGame();
    const [elevationLabel, trackLabel, landmarkLabel, playLabel, waterLiftLabel, bridgeLabel, rainbowBridgeLabel] = legendLabels[locale];
    const [modeLabel, regionLabel, terrainLabel, dioramaLabel, , normalizeLabel] = worldLabels[locale];
    const modeLabels = { region: regionLabel, mesh: terrainLabel, dial: dioramaLabel };
    const overviewRegions = mode !== 'region' && overview.regions.length ? overview.regions : undefined;
    const cursor = mode === 'region' ? elevationCursor : undefined;
    const cursorValue = cursor?.value;
    const cursorRegion = elevationCursor && mode === 'region' ? region : undefined;
    const slice = useMemo(() => !cursorRegion || cursorValue == null ? null : resolveElevationSlice(cursorRegion, cursorValue),
        [cursorRegion, cursorValue]);
    const { legendKinds, mushroomTracks, showMechanisms } = useMemo(() => {
        const tierById = new Map(region.floors.map(({ id, number }) => [id, number]));
        const connections = overviewRegions
            ? overviewRegions.flatMap((item) => item.connections ?? [])
            : slice ? region.connections.filter((link) => elevationMatchesConnection(link, slice))
                : visibleConnections(region.connections, floor, tierById);
        const visible = new Set(connections.map(({ kind }) => kind));
        return {
            legendKinds: connectionKinds.filter((kind) => visible.has(kind)),
            mushroomTracks: connections.some(({ kind, positions }) => kind === 'launch' && positions.length === 2),
            showMechanisms: overviewRegions ? overviewRegions.some((item) => Boolean(item.mechanismPaths?.length))
                : region.mechanisms?.some((item) => slice ? elevationMatchesMechanism(item, slice)
                    : floor === null || item.floors.some((id) => tierById.get(id) === floor)),
        };
    }, [region, floor, overviewRegions, slice]);
    const localElevation = mode === 'mesh' && !overview.normalized &&
        (overviewRegions?.find(({ subregion }) => subregion === (overview.hovered ?? region.subregion)) ?? overviewRegions?.[0]);
    const elevation = localElevation ? localElevation.elevation : overviewRegions ? worldElevation(overviewRegions) : region.elevation;
    const areaName = localElevation ? localName(localElevation.names, locale).trim() : '';
    const legendItems = legendKinds.map((kind) => {
        if (kind === 'waterLift') return { kind, label: waterLiftLabel, localized: 'ui' };
        if (kind === 'bridge') return { kind, label: bridgeLabel, localized: 'ui' };
        if (kind === 'rainbowBridge') return { kind, label: rainbowBridgeLabel, localized: 'ui' };
        return { kind, label: tGame(legendGameKeys[kind]), localized: 'game' };
    });
    const hasLandmarks = Boolean(region.landmark || region.mechanisms?.some(({ kind }) => kind === 'wheel'));
    const canPlayMotion = mode === 'region' && (showMechanisms || Boolean(region.landmark?.rotors?.length && showLandmarks));
    const connectionsText = legendItems.filter(({ localized }) => localized === 'game').map(({ label }) => label).join('');
    const labelText = elevationLabel + elevation.join(' m ') + ' m' + (showMechanisms ? trackLabel : '') +
        legendItems.filter(({ localized }) => localized === 'ui').map(({ label }) => label).join('') +
        landmarkLabel + playLabel + normalizeLabel + modeLabel + regionLabel + terrainLabel + dioramaLabel;
    const fontOwner = useFontRegion(useMemo(() => {
        const face = locale === 'ja-JP' ? 'm' : 'h';
        return [
            { faces: [face, 'r'], text: connectionsText + rubyFontText(areaName), localized: 'game' },
            { faces: [face], text: labelText, localized: 'ui' },
        ];
    }, [locale, connectionsText, labelText, areaName]));

    const modeControl = <SegmentedControl ref={compact ? fontOwner : undefined}
        className={compact ? styles.compactModeControl : undefined}
        data-layer-fit={compact || undefined} aria-label={modeLabel}
        data-mode={mode} data-pending-mode={pendingMode} aria-busy={Boolean(pendingMode)}
        value={mode} onChange={onMode} onReselect={pendingMode ? onMode : undefined}
        options={previewModes.map((value) => ({
            value, label: modeLabels[value], inputData: { 'data-world-mode': value },
            onIntent: value === 'dial' ? onDialIntent : undefined,
        }))} />;
    if (compact) return modeControl;
    return <div ref={fontOwner} className={styles.legendStack} data-layer-fit>
        <aside className={styles.legend}>
            {(legendItems.length > 0 || showMechanisms) && <ul>
                {legendItems.map(({ kind, label }) => {
                    const bridge = kind === 'bridge' || kind === 'rainbowBridge';
                    const style = bridge ? undefined : facilityStyle[kind];
                    return <li key={kind} data-kind={kind}
                        style={style && !('dayColor' in style) ? { '--facility-color': style.color } as CSSProperties : undefined}>
                        <button type="button" className={styles.facilityToggle} aria-pressed={!hidden.has(kind)}
                            disabled={mode === 'dial'} onClick={() => onToggleFacility(kind)}>
                            {bridge ? <span className={classNames(styles.bridgeSwatch, kind === 'rainbowBridge' && styles.rainbowSwatch)}
                                aria-hidden="true" /> :
                                <span className={styles.legendSwatch} aria-hidden="true"
                                    data-dashed={kind === 'zipline' || kind === 'jumpMachine' || (kind === 'launch' && mushroomTracks) || undefined}
                                    data-point-only={kind === 'launch' && !mushroomTracks || undefined}>
                                    <i data-shape={style?.shape} />
                                </span>}
                            {label}
                        </button>
                    </li>;
                })}
                {showMechanisms && <li data-kind="mechanism">
                    <button type="button" className={styles.facilityToggle} aria-pressed={!hidden.has('mechanism')}
                        disabled={mode === 'dial'} onClick={() => onToggleFacility('mechanism')}>
                        <span className={classNames(styles.legendSwatch, styles.mechanismSwatch)} aria-hidden="true" data-dashed="true" />
                        {trackLabel}
                    </button>
                </li>}
            </ul>}
            {cursor && cursorRegion ? <ElevationTrack key={region.level} region={cursorRegion} floor={floor} cursor={cursor}
                slice={slice} label={elevationLabel} locale={locale} /> : <div className={styles.elevationKey}>
                <div className={styles.elevationRamp} style={{ backgroundImage: elevationGradient }} />
                <div className={styles.elevationRange}>
                    <span className={styles.elevationValue}>{elevation[0]} m</span>
                    <span title={areaName ? elevationLabel : undefined}>
                        {areaName ? <RubyText text={areaName} /> : elevationLabel}
                    </span>
                    <span className={styles.elevationValue}>{elevation[1]} m</span>
                </div>
            </div>}
        </aside>
        <div className={styles.legendToggles}>
            <label className={styles.legendToggle}>
                <input type="checkbox" checked={showLandmarks} disabled={mode !== 'region' || !hasLandmarks}
                    onChange={(event) => onShowLandmarks(event.currentTarget.checked)} />
                <span data-label={landmarkLabel}>{landmarkLabel}</span>
            </label>
            <label className={styles.legendToggle}>
                <input type="checkbox" checked={playingMechanisms} disabled={!canPlayMotion}
                    onChange={(event) => onPlayMechanisms(event.currentTarget.checked)} />
                <span data-label={playLabel}>{playLabel}</span>
            </label>
            <label className={styles.legendToggle}>
                <input type="checkbox" checked={overview.normalized} data-world-normalize
                    disabled={mode !== 'mesh' || overview.busy || !overviewRegions}
                    onChange={(event) => overview.onNormalize(event.currentTarget.checked)} />
                <span data-label={normalizeLabel}>{normalizeLabel}</span>
            </label>
        </div>
        {modeControl}
    </div>;
}
