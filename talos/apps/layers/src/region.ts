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

export const connectionKinds = ['rope', 'lift', 'waterLift', 'launch', 'jumpMachine', 'zipline', 'bridge'] as const;

export interface Connection {
    id: string;
    kind: (typeof connectionKinds)[number];
    positions: Position[];
    floors: number[];
    apex?: number;
}

export type FacilityKind = Connection['kind'] | 'mechanism';

type RockModelId = 'manual' | 'automatic';
interface RockModel {
    vertices: number[];
    normals: number[];
    indices: number[];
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
} & ({
    vertices: number[];
    indices: number[];
    body?: undefined;
} | {
    body: { model: RockModelId; scale: Position; rotation: Position };
}) | {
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
    batches: (GeometrySize & { id: number })[];
    landmark?: GeometrySize & { binary: string; styles?: LandmarkStyle[]; rotors?: (GeometrySize & Spin)[] };
    floors: Floor[];
    connections: Connection[];
    mechanisms?: Mechanism[];
    rockModels?: Partial<Record<RockModelId, RockModel>>;
    points: Record<string, Anchor>;
    labels: (Anchor & { id: string; names: Names; site?: string })[];
    portals: Portal[];
}

export interface GeometrySize {
    positions: number;
    indices: number;
}

export interface Geometry {
    positions: Float32Array;
    indices: Uint32Array;
}

interface LandmarkStyle {
    start: number;
    count: number;
    color?: number;
    opacity?: number;
}

interface Spin {
    pivot: Position;
    axis: Position;
    speed: number;
    motion?: { frameRate: number; angles: number[] };
}

export interface Landmark {
    base: Geometry;
    styles?: LandmarkStyle[];
    rotors: (Geometry & Spin)[];
}

export type Region = Omit<Manifest, 'batches'> & {
    batches: (Geometry & { id: number })[];
};
export type TerrainSource = Pick<Manifest, 'binary' | 'batches'>;
export type Terrain = Pick<Region, 'binary' | 'batches'>;
export type LandmarkSource = Pick<Manifest, 'level' | 'landmark'>;

export const defaultDestination: Destination = { regionKey: 'Wuling', subregion: 'WL_11', level: 'map02_lv011' };
export type RegionIndex = Record<string, string>;
const levelPattern = /^(?:map0[12]_lv|indie_dg|dung01_wrdg)\d{3}$/;
export const isLayerLevel = (level: string) => levelPattern.test(level);
let regionIndex: RegionIndex | undefined;
const recentRegions = new Map<string, Region>();

export function localName(names: Names, locale: string): string {
    return names[locale] ?? names['en-US'] ?? names['zh-CN'] ?? '';
}

export async function readAsset(file: string, signal: AbortSignal, base?: string): Promise<Response> {
    const path = new URL(base || import.meta.env.VITE_LAYERS_MANIFEST_BASE || '/layer/regions/', location.origin);
    const response = await fetch(new URL(file, path), { signal });
    if (!response.ok) throw new Error('Layer map data returned HTTP ' + response.status + ' · ' + file);
    return response;
}

export async function readGeometryAsset(file: string, signal: AbortSignal): Promise<ArrayBuffer> {
    return (await readAsset(file, signal, import.meta.env.VITE_LAYERS_GEOMETRY_BASE)).arrayBuffer();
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

export async function loadTerrain(source: TerrainSource, signal: AbortSignal): Promise<Terrain> {
    signal.throwIfAborted();
    const cached = [...recentRegions.values()].find(({ binary }) => binary === source.binary);
    if (cached) return { binary: cached.binary, batches: cached.batches };
    const bytes = await readGeometryAsset(source.binary, signal);
    let offset = 0;
    const batches = source.batches.map(({ id, positions, indices }) => {
        const points = new Float32Array(bytes, offset, positions);
        offset += points.byteLength;
        const triangles = new Uint32Array(bytes, offset, indices);
        offset += triangles.byteLength;
        return { id, positions: points, indices: triangles };
    });
    if (offset !== bytes.byteLength) throw new Error('Layer map geometry size does not match its manifest');
    signal.throwIfAborted();
    return { binary: source.binary, batches };
}

export async function loadRegion(target: Destination, signal: AbortSignal, prepared?: Terrain): Promise<Region> {
    signal.throwIfAborted();
    const cached = recentRegions.get(target.level);
    if (cached?.regionKey === target.regionKey && cached.subregion === target.subregion) {
        recentRegions.delete(target.level);
        recentRegions.set(target.level, cached);
        return cached;
    }
    const manifest = await loadManifest(target, signal);
    const { batches } = prepared?.binary === manifest.binary ? prepared : await loadTerrain(manifest, signal);
    signal.throwIfAborted();
    const region = { ...manifest, batches };
    recentRegions.set(target.level, region);
    // Revisit the last scene without holding its WebGL resources alive.
    if (recentRegions.size > 2) recentRegions.delete(recentRegions.keys().next().value!);
    return region;
}

export async function loadLandmark(region: LandmarkSource, signal: AbortSignal): Promise<Landmark | undefined> {
    const landmark = region.landmark;
    if (!landmark) return;
    const { binary, rotors = [], styles = [] } = landmark;
    const parts = [landmark, ...rotors];
    const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0 && value % 3 === 0;
    const validPoint = (point: Position) => point?.length === 3 && point.every(Number.isFinite);
    if (!new RegExp('^' + region.level + '-landmarks-[a-f0-9]{12}[.]bin$').test(binary) ||
        parts.some(({ positions, indices }) => !validCount(positions) || !validCount(indices)) ||
        styles.some(({ start, count, color, opacity }, index) => {
            const previous = styles[index - 1];
            return !validCount(start) || !validCount(count) || !count || start + count > landmark.indices ||
                (previous && previous.start + previous.count > start) ||
                (color !== undefined && (!Number.isInteger(color) || color < 0 || color > 0xffffff)) ||
                (opacity !== undefined && (!Number.isFinite(opacity) || opacity < 0 || opacity > 1));
        }) ||
        rotors.some(({ pivot, axis, speed, motion }) => !validPoint(pivot) || !validPoint(axis) || !axis.some(Boolean) ||
            !Number.isFinite(speed) || !speed || (motion && (!Number.isFinite(motion.frameRate) || motion.frameRate <= 0 ||
            !Array.isArray(motion.angles) || motion.angles.length < 2 ||
            !motion.angles.every((angle) => Number.isFinite(angle) && Math.abs(angle) <= Math.PI + 1e-6))))) {
        throw new Error('Unsupported landmark geometry');
    }
    const bytes = await readGeometryAsset(binary, signal);
    const size = parts.reduce((size, { positions, indices }) => size + (positions + indices) * 4, 0);
    if (bytes.byteLength !== size) throw new Error('Landmark geometry size does not match its manifest');
    signal.throwIfAborted();
    let offset = 0;
    const read = ({ positions, indices }: GeometrySize): Geometry => {
        const geometry = {
            positions: new Float32Array(bytes, offset, positions),
            indices: new Uint32Array(bytes, offset + positions * 4, indices),
        };
        offset += (positions + indices) * 4;
        return geometry;
    };
    const base = read(landmark);
    return { base, styles: landmark.styles,
        rotors: rotors.map(({ positions, indices, ...spin }) => ({ ...spin, ...read({ positions, indices }) })) };
}
