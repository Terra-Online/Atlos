import { MathUtils } from 'three';
import { getLayerByTier } from '@/store/layer';
import { curves, type Motion } from '@/services/map/core/canvas/canvasMarkerMotion';
import { surfaceIntersectsSlice } from '../scene/elements/bridgeScene.ts';
import { elevationGap, heightScale } from '../scene/region/floorMesh.ts';
import type { Anchor, Connection, Mechanism, Names, Position, Region } from './region';

export const markerFadeDuration = 200;

export interface ElevationPreset {
    tier: number;
    label: string;
    elevation: number;
    position: number;
    floorIds: number[];
    names: Names[];
}

export interface ElevationSlice {
    elevation: number;
    halfBand: number;
    min: number;
    max: number;
    activeBatchIds: ReadonlySet<number>;
    sliceBase: boolean;
}

type Distribution = { min: number; p10: number; median: number; p90: number; max: number; count: number };
const distributions = new WeakMap<Float32Array, Distribution>();

function distribution(positions: Float32Array): Distribution | undefined {
    const cached = distributions.get(positions);
    if (cached) return cached;
    const heights = new Float32Array(positions.length / 3);
    if (!heights.length) return;
    for (let i = 0; i < heights.length; i++) heights[i] = positions[i * 3 + 1];
    heights.sort();
    const percentile = (fraction: number) => {
        const index = (heights.length - 1) * fraction;
        return MathUtils.lerp(heights[Math.floor(index)], heights[Math.ceil(index)], index % 1);
    };
    const result = { min: heights[0], p10: percentile(0.1), median: percentile(0.5), p90: percentile(0.9),
        max: heights[heights.length - 1], count: heights.length };
    distributions.set(positions, result);
    return result;
}

export function computeElevationPresets(region: Region): ElevationPreset[] {
    const [min, max] = region.elevation;
    const byTier = new Map<number, { floorIds: number[]; names: Names[] }>();
    for (const { id, number: tier, names } of region.floors) {
        if (tier === 0) continue;
        const preset = byTier.get(tier) ?? { floorIds: [], names: [] };
        preset.floorIds.push(id);
        preset.names.push(names);
        byTier.set(tier, preset);
    }
    const batches = new Map(region.batches.map(({ id, positions }) => [id, positions]));
    return [...byTier].flatMap(([tier, preset]) => {
        const stats = preset.floorIds.flatMap((id) => {
            const positions = batches.get(id);
            const result = positions && distribution(positions);
            return result ? [result] : [];
        }).sort((a, b) => a.median - b.median);
        let remaining = stats.reduce((count, batch) => count + batch.count, 0) / 2;
        const middle = stats.findIndex(({ count }) => (remaining -= count) <= 0);
        // Average the two central batch medians when the vertex weights split exactly in half.
        const median = middle < 0 ? (min + max) / 2 : remaining === 0 && stats[middle + 1]
            ? (stats[middle].median + stats[middle + 1].median) / 2 : stats[middle].median;
        const elevation = MathUtils.clamp(median, min, max);
        const label = getLayerByTier(tier) ?? (tier < 0 ? 'B' : 'L') + Math.abs(tier);
        return [{ ...preset, tier, label, elevation, position: max > min ? (elevation - min) / (max - min) : 0.5 }];
    }).sort((a, b) => a.position - b.position || a.tier - b.tier);
}

export function resolveElevationSlice(region: Region, elevation: number): ElevationSlice {
    const [lowest, highest] = region.elevation;
    elevation = MathUtils.clamp(elevation, lowest, highest);
    const halfBand = MathUtils.clamp((highest - lowest) * 0.06, 8, 30);
    const min = elevation - halfBand;
    const max = elevation + halfBand;
    const activeBatchIds = new Set<number>();
    const gap = elevationGap(region.level);
    let sliceBase = false;
    for (const { id, positions } of region.batches) {
        const stats = distribution(positions);
        if (!stats) continue;
        // Zenith's small base strip is outside the central percentiles.
        if (id === 0 && (stats.p90 - stats.p10 > halfBand * 2 ||
            (gap && stats.min <= gap.start && stats.max >= gap.end))) {
            sliceBase = true;
        } else if (stats.p10 <= max && stats.p90 >= min) {
            activeBatchIds.add(id);
        }
    }
    return { elevation, halfBand, min, max, activeBatchIds, sliceBase };
}

export function elevationMatchesAnchor({ floor, position }: Anchor, slice: ElevationSlice): boolean {
    return floor > 0 ? slice.activeBatchIds.has(floor) :
        floor === 0 && position[1] >= slice.min && position[1] <= slice.max;
}

export function markerMatchesHeight(anchor: Anchor & { tier: number; id: string }, floor: number | null,
    slice: ElevationSlice | null, activeId?: string): boolean {
    return slice ? elevationMatchesAnchor(anchor, slice) :
        floor === null || anchor.tier === floor || anchor.id === activeId;
}

export function syncMarkerVisibility(motion: Motion, visible: boolean, now: number, reducedMotion: boolean): void {
    const target = visible ? 1 : 0;
    if (reducedMotion) motion.jump(target);
    else motion.to(target, now, markerFadeDuration, curves.standard);
}

function pathMatches(positions: Position[], slice: ElevationSlice, apex = -Infinity): boolean {
    if (!positions.length) return false;
    let min = Infinity;
    let max = apex;
    for (const [, y] of positions) {
        min = Math.min(min, y);
        max = Math.max(max, y);
    }
    // A continuous path crosses every elevation between its extrema.
    return min <= slice.max && max >= slice.min;
}

export function elevationMatchesConnection(connection: Connection, slice: ElevationSlice): boolean {
    const { kind, positions, apex, surface } = connection;
    if (surface) return surfaceIntersectsSlice(positions, surface, slice, heightScale);
    if (connection.floors.some((id) => id > 0 && slice.activeBatchIds.has(id))) return true;
    const arc = (kind === 'launch' || kind === 'jumpMachine') && positions.length === 2;
    return pathMatches(positions, slice, arc ? apex ?? Math.max(positions[0][1], positions[1][1]) + 3 : undefined);
}

export function elevationMatchesMechanism(mechanism: Mechanism, slice: ElevationSlice): boolean {
    if (mechanism.floors.some((id) => id > 0 && slice.activeBatchIds.has(id))) return true;
    if (mechanism.kind !== 'wheel') return pathMatches(mechanism.path, slice);
    const { axis, center, radius, halfWidth } = mechanism;
    const axisY = Math.abs(axis[1]) / (Math.hypot(...axis) || 1);
    // Wheels use unscaled dimensions in the rendered scene. Convert their vertical extent to game meters.
    const extent = (radius * Math.sqrt(Math.max(0, 1 - axisY ** 2)) + halfWidth * axisY) / heightScale;
    return center[1] - extent <= slice.max && center[1] + extent >= slice.min;
}
