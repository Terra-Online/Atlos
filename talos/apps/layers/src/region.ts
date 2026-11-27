import type { MapScope } from '@/services/routing/mapView';

export type Position = [number, number, number];
export type Names = Record<string, string>;

export interface Floor {
    id: number;
    number: number;
    names: Names;
}

export interface Anchor {
    position: Position;
    floor: number;
}

export const connectionKinds = ['rope', 'lift', 'launch', 'jumpMachine'] as const;

export interface Connection {
    id: string;
    kind: (typeof connectionKinds)[number];
    positions: Position[];
    floors: number[];
    apex?: number;
}

export type Mechanism = {
    id: string;
    floors: number[];
} & ({
    kind: 'rock' | 'lotus';
    path: Position[];
    rate: number;
    mode: 'once' | 'loop' | 'return';
    turns?: boolean;
    vertices: number[];
    indices: number[];
} | {
    kind: 'wheel';
    center: Position;
    axis: Position;
    radius: number;
    halfWidth: number;
    period: number;
    sign: number;
});

export function visibleConnections(connections: Connection[], floor: number | null, tierById: ReadonlyMap<number, number>) {
    return floor === null ? connections : connections.filter((link) => link.floors.some((id) => tierById.get(id) === floor));
}

export interface Destination {
    regionKey: string;
    level: string;
    subregion: string;
    departure?: Position;
    arrival?: Position;
}

export interface Portal extends Anchor {
    id: string;
    target: string;
    regionKey: string;
    subregion: string;
    names: Names;
    arrival: Position;
    bearing: [number, number];
}

interface Manifest {
    version: number;
    subregion: string;
    regionKey: string;
    level: string;
    scene: string;
    binary: string;
    elevation: [number, number];
    batches: { id: number; positions: number; indices: number }[];
    floors: Floor[];
    connections: Connection[];
    mechanisms?: Mechanism[];
    points: Record<string, Anchor>;
    labels: (Anchor & { id: string; names: Names; site?: string })[];
    portals: Portal[];
}

export type Region = Omit<Manifest, 'batches'> & {
    batches: { id: number; positions: Float32Array; indices: Uint32Array }[];
};

export const defaultDestination: Destination = { regionKey: 'Wuling', subregion: 'WL_11', level: 'map02_lv011' };
export type RegionIndex = Record<string, string>;
const levelPattern = /^(?:map0[12]_lv|indie_dg|dung01_wrdg)\d{3}$/;
export const isLayerLevel = (level: string) => levelPattern.test(level);
let regionIndex: RegionIndex | undefined;
const recentRegions = new Map<string, Region>();

export function localName(names: Names, locale: string): string {
    return names[locale] ?? names['en-US'] ?? names['zh-CN'] ?? '';
}

async function readAsset(file: string, signal: AbortSignal, base?: string): Promise<Response> {
    const path = new URL(base || import.meta.env.VITE_LAYERS_MANIFEST_BASE || '/layer/regions/', location.origin);
    const response = await fetch(new URL(file, path), { signal });
    if (!response.ok) throw new Error('Layer map data returned HTTP ' + response.status + ' · ' + file);
    return response;
}

export async function loadRegionIndex(signal: AbortSignal): Promise<RegionIndex> {
    signal.throwIfAborted();
    if (regionIndex) return regionIndex;
    const index: { version: number; regions: RegionIndex } = await (await readAsset('index.json', signal)).json();
    if (index.version !== 2 || !index.regions?.[defaultDestination.subregion] ||
        Object.entries(index.regions).some(([id, level]) => !/^(?:WL|VL|ES)_\d+$/.test(id) || !isLayerLevel(level))) {
        throw new Error('Unsupported layer map region index');
    }
    signal.throwIfAborted();
    return regionIndex = index.regions;
}

async function loadManifest(target: Destination, signal: AbortSignal): Promise<Manifest> {
    if (!isLayerLevel(target.level)) throw new Error('Invalid layer map level');
    const manifest: Manifest = await (await readAsset(target.level + '.json', signal)).json();
    if (manifest.version !== 2 || manifest.level !== target.level || manifest.subregion !== target.subregion ||
        manifest.regionKey !== target.regionKey ||
        !new RegExp('^' + target.level + '-[a-f0-9]{12}\\.bin$').test(manifest.binary)) {
        throw new Error('Unsupported layer map region data');
    }
    return manifest;
}

/** A subregion can contain separate scenes behind its own crossings. */
export async function findLayerPointLevel(scope: MapScope, signal: AbortSignal): Promise<string | undefined> {
    const { regionKey, subregionKey: subregion, pointId } = scope;
    if (!subregion || !pointId) return;
    const first = (await loadRegionIndex(signal))[subregion];
    if (!first) return;
    const pending = new Set([first]);
    for (const level of pending) {
        signal.throwIfAborted();
        const cached = recentRegions.get(level);
        const manifest = cached?.regionKey === regionKey && cached.subregion === subregion
            ? cached : await loadManifest({ regionKey, subregion, level }, signal);
        if (Object.prototype.hasOwnProperty.call(manifest.points, pointId)) return level;
        for (const portal of manifest.portals) {
            if (portal.regionKey === regionKey && portal.subregion === subregion) pending.add(portal.target);
        }
    }
    return undefined;
}

export async function loadRegion(target: Destination, signal: AbortSignal): Promise<Region> {
    signal.throwIfAborted();
    const cached = recentRegions.get(target.level);
    if (cached?.regionKey === target.regionKey && cached.subregion === target.subregion) {
        recentRegions.delete(target.level);
        recentRegions.set(target.level, cached);
        return cached;
    }
    const manifest = await loadManifest(target, signal);
    const bytes = await (await readAsset(manifest.binary, signal, import.meta.env.VITE_LAYERS_GEOMETRY_BASE)).arrayBuffer();
    let offset = 0;
    const batches = manifest.batches.map(({ id, positions, indices }) => {
        const points = new Float32Array(bytes, offset, positions);
        offset += points.byteLength;
        const triangles = new Uint32Array(bytes, offset, indices);
        offset += triangles.byteLength;
        return { id, positions: points, indices: triangles };
    });
    if (offset !== bytes.byteLength) throw new Error('Layer map geometry size does not match its manifest');
    signal.throwIfAborted();
    const region = { ...manifest, batches };
    recentRegions.set(target.level, region);
    // Revisit the last scene without holding its WebGL resources alive.
    if (recentRegions.size > 2) recentRegions.delete(recentRegions.keys().next().value!);
    return region;
}
