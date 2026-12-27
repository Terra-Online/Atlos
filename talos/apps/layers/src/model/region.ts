import type { MapScope } from '@/services/routing/mapView';
import { decodeTransport, isGeometrySize, validCount } from './geometryTransport.ts';

export { isGeometrySize };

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

export const connectionKinds = ['rope', 'lift', 'waterLift', 'launch', 'jumpMachine', 'zipline', 'bridge', 'rainbowBridge'] as const;

export interface Connection {
    id: string;
    kind: (typeof connectionKinds)[number];
    positions: Position[];
    floors: number[];
    apex?: number;
    surface?: { indices: number[]; deck?: true };
}

export function validConnectionSurfaces(connections: Connection[] | undefined): boolean {
    return connections === undefined || (Array.isArray(connections) && connections.every((link) => {
        if (!link || typeof link !== 'object' || Array.isArray(link)) return false;
        if (link.surface === undefined) return true;
        const indices = link.surface?.indices;
        return link.kind === 'bridge' && Array.isArray(link.floors) && link.floors.every(Number.isInteger) &&
            (link.surface?.deck === undefined || link.surface.deck === true) &&
            Array.isArray(link.positions) &&
            link.positions.every((point) => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite)) &&
            Array.isArray(indices) && indices.length > 0 && indices.length % 3 === 0 &&
            indices.every((index) => Number.isInteger(index) && index >= 0 && index < link.positions.length);
    }));
}

export type FacilityKind = Connection['kind'] | 'mechanism';

type RockModelId = 'manual' | 'automatic' | 'board';
interface RockModel {
    vertices: number[];
    normals: number[];
    indices: number[];
}

export type Mechanism = {
    id: string;
    floors: number[];
} & ({
    kind: 'rock' | 'lotus' | 'board';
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

export function visibleConnections<T extends Connection>(connections: T[], floor: number | null, tierById: ReadonlyMap<number, number>) {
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
    landmark?: GeometrySize & { binary: string; fitPoints?: Position[]; styles?: LandmarkStyle[]; rotors?: (GeometrySize & Spin)[] };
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
    indexType?: 'u16' | 'u32';
}

export interface Geometry {
    positions: Float32Array;
    indices: Uint16Array | Uint32Array;
}

export function decodeGeometry(input: ArrayBuffer, parts: readonly GeometrySize[], error: string) {
    const bytes = decodeTransport(input, parts, error);
    let offset = 0;
    return parts.map((part) => {
        const { positions, indices, indexType } = part;
        const narrow = indexType === 'u16';
        const indexOffset = offset + positions * 4;
        const indexEnd = indexOffset + indices * (narrow ? 2 : 4);
        // An odd number of Uint16 indices leaves two bytes before the next aligned block.
        const end = indexEnd + (narrow && indices % 2 ? 2 : 0);
        const geometry = {
            positions: new Float32Array(bytes, offset, positions),
            indices: narrow ? new Uint16Array(bytes, indexOffset, indices) : new Uint32Array(bytes, indexOffset, indices),
        };
        offset = end;
        return geometry;
    });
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
const levelPattern = /^(?:map0[12]_lv|indie_dg|dung01_wrdg|base01_lv)\d{3}$/;
export const isLayerLevel = (level: string) => levelPattern.test(level);
export interface Pending<T> {
    controller: AbortController;
    promise: Promise<T>;
    readers: number;
}

// Both production entries pin the validated region index to their catalog.
// The dev server can replace the index independently of the bundle.
let regionIndex: RegionIndex | undefined = typeof __LAYER_INDEX__ !== 'undefined' ? __LAYER_INDEX__ ?? undefined : undefined;
const geometryFiles = typeof __LAYER_GEOMETRY__ !== 'undefined' ? __LAYER_GEOMETRY__ : null;
const manifests = new Map<string, Manifest>();
const recentRegions = new Map<string, Region>();
const recentLandmarks = new Map<string, ArrayBuffer>();
const pendingIndex = new Map<string, Pending<RegionIndex>>();
const pendingManifests = new Map<string, Pending<Manifest>>();
const pendingRegions = new Map<string, Pending<Region>>();
const pendingLandmarks = new Map<string, Pending<Landmark | undefined>>();
const pendingGeometry = new Map<string, Pending<ArrayBuffer>>();

export function peekRegionIndex(): RegionIndex | undefined {
    return regionIndex;
}

export function peekRegion(target: Destination): Region | undefined {
    const cached = recentRegions.get(target.level);
    return cached?.regionKey === target.regionKey && cached.subregion === target.subregion ? cached : undefined;
}

export function indexedLayerDestination({ regionKey, subregionKey }: MapScope, available: RegionIndex,
    subregions: readonly string[], recent?: { regionKey: string; subregionKey: string; level: string }): Destination | undefined {
    const remembered = recent?.regionKey === regionKey ? recent.subregionKey : undefined;
    const subregion = subregionKey ?? (remembered && available[remembered] ? remembered : subregions.find((id) => available[id]));
    const level = subregion && available[subregion];
    if (subregion && level) return { regionKey, subregion,
        level: recent && remembered === subregion && isLayerLevel(recent.level) ? recent.level : level };
    return undefined;
}

export function shareLoad<T>(pending: Map<string, Pending<T>>, key: string, signal: AbortSignal | undefined,
    load: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    let request = pending.get(key);
    if (!request) {
        const controller = new AbortController();
        const started: Pending<T> = {
            controller, readers: 0,
            promise: load(controller.signal).catch((error) => {
                // Stop any outstanding sibling reads, for instance the index if world.json failed.
                controller.abort();
                throw error;
            }).finally(() => {
                if (pending.get(key) === started) pending.delete(key);
            }),
        };
        pending.set(key, started);
        request = started;
    }
    const shared = request;
    shared.readers++;
    if (!signal) return shared.promise;
    return new Promise((resolve, reject) => {
        const abort = () => {
            // A canceled consumer must not interrupt a prefetch or another view.
            if (--shared.readers === 0 && pending.get(key) === shared) {
                pending.delete(key);
                shared.controller.abort();
            }
            reject(
                signal.reason instanceof Error
                    ? signal.reason
                    : new DOMException(typeof signal.reason === 'string' ? signal.reason : 'Aborted', 'AbortError'),
            );
        };
        signal.addEventListener('abort', abort, { once: true });
        void shared.promise.then(resolve, reject).finally(() => {
            signal.removeEventListener('abort', abort);
        });
    });
}

function rememberRecent<T>(cache: Map<string, T>, key: string, value: T) {
    // Keep only the two most recently used sets of decoded geometry.
    cache.delete(key);
    cache.set(key, value);
    if (cache.size > 2) cache.delete(cache.keys().next().value!);
    return value;
}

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
    return shareLoad(pendingGeometry, file, signal, async (shared) =>
        (await readAsset(file, shared, import.meta.env.VITE_LAYERS_GEOMETRY_BASE)).arrayBuffer());
}

export async function loadRegionIndex(signal?: AbortSignal): Promise<RegionIndex> {
    signal?.throwIfAborted();
    if (regionIndex) return regionIndex;
    return shareLoad(pendingIndex, 'index.json', signal, async (shared) => {
        const index = await (await readAsset('index.json', shared)).json() as { version: number; regions: RegionIndex };
        if (index.version !== 2 || !index.regions?.[defaultDestination.subregion] ||
            Object.entries(index.regions).some(([id, level]) => !/^(?:WL|VL|ES|DJ)_\d+$/.test(id) || !isLayerLevel(level))) {
            throw new Error('Unsupported layer map region index');
        }
        shared.throwIfAborted();
        return regionIndex = index.regions;
    });
}

export async function loadManifest(target: Destination, signal: AbortSignal): Promise<Manifest> {
    signal.throwIfAborted();
    if (!isLayerLevel(target.level)) throw new Error('Invalid layer map level');
    const { level } = target;
    const manifest = manifests.get(level) ?? await shareLoad<Manifest>(pendingManifests, level, signal, async (shared) => {
        const data = await (await readAsset(level + '.json', shared)).json() as Manifest;
        if (data.version !== 2 || data.level !== level || !new RegExp('^' + level + '-[a-f0-9]{12}\\.bin$').test(data.binary) ||
            !validConnectionSurfaces(data.connections)) {
            throw new Error('Unsupported layer map region data');
        }
        shared.throwIfAborted();
        manifests.set(level, data);
        return data;
    });
    if (manifest.subregion !== target.subregion || manifest.regionKey !== target.regionKey) {
        if (manifests.get(level) === manifest) manifests.delete(level);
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
    const pending = new Set<string>([first]);
    for (const level of pending) {
        signal.throwIfAborted();
        const target: Destination = { regionKey, subregion, level };
        const manifest: Pick<Manifest, 'points' | 'portals'> = peekRegion(target) ?? await loadManifest(target, signal);
        if (Object.prototype.hasOwnProperty.call(manifest.points, pointId)) return level;
        for (const portal of manifest.portals) {
            if (portal.regionKey === regionKey && portal.subregion === subregion) pending.add(portal.target);
        }
    }
    return undefined;
}

export async function loadTerrain(source: TerrainSource, signal: AbortSignal, prefetched?: ArrayBuffer): Promise<Terrain> {
    signal.throwIfAborted();
    const cached = [...recentRegions.values()].find(({ binary }) => binary === source.binary);
    if (cached) return { binary: cached.binary, batches: cached.batches };
    const bytes = prefetched ?? await readGeometryAsset(source.binary, signal);
    signal.throwIfAborted();
    const geometry = decodeGeometry(bytes, source.batches, 'Layer map geometry size does not match its manifest');
    signal.throwIfAborted();
    return { binary: source.binary, batches: source.batches.map(({ id }, index) => ({ id, ...geometry[index] })) };
}

async function loadWithHint(target: Destination, signal: AbortSignal, kind?: 'terrain' | 'landmark') {
    const request = loadManifest(target, signal);
    const files = isLayerLevel(target.level) && !manifests.has(target.level) ? geometryFiles?.[target.level] : undefined;
    const hint = kind && files?.[kind === 'terrain' ? 0 : 1];
    if (!hint || (kind === 'landmark' && recentLandmarks.has(hint))) return { manifest: await request };

    // A stale catalog must neither block nor fail a different file selected by the manifest.
    // Cancel only this reader, since a world preview may still need the hinted transfer.
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const bytes = readGeometryAsset(hint, controller.signal);
    const detach = () => signal.removeEventListener('abort', cancel);
    // A failed transfer can settle before the JSON. Only propagate it if the hint matches.
    void bytes.then(detach, detach);
    const manifest = await request;
    if (hint === (kind === 'terrain' ? manifest.binary : manifest.landmark?.binary)) return { manifest, bytes };
    cancel();
    return { manifest };
}

const destinationKey = ({ regionKey, subregion, level }: Destination) => [regionKey, subregion, level].join('/');

export async function loadRegion(target: Destination, signal?: AbortSignal, prepared?: Terrain): Promise<Region> {
    signal?.throwIfAborted();
    const cached = peekRegion(target);
    if (cached) return rememberRecent(recentRegions, target.level, cached);
    return shareLoad(pendingRegions, destinationKey(target), signal, async (shared) => {
        const { manifest, bytes } = await loadWithHint(target, shared, prepared ? undefined : 'terrain');
        try {
            const { batches } = prepared?.binary === manifest.binary ? prepared :
                await loadTerrain(manifest, shared, bytes && await bytes);
            shared.throwIfAborted();
            return rememberRecent(recentRegions, target.level, { ...manifest, batches });
        } catch (error) {
            if (!shared.aborted && manifests.get(target.level) === manifest) manifests.delete(target.level);
            throw error;
        }
    });
}

export async function loadRegionLandmark(target: Destination, signal: AbortSignal): Promise<Landmark | undefined> {
    // The binary may have finished before another reader joins the pending manifest.
    return shareLoad(pendingLandmarks, destinationKey(target), signal, async (shared) => {
        const { manifest, bytes } = await loadWithHint(target, shared, 'landmark');
        return loadLandmark(manifest, shared, bytes && await bytes);
    });
}

export async function loadLandmark(region: LandmarkSource, signal: AbortSignal, prefetched?: ArrayBuffer): Promise<Landmark | undefined> {
    signal.throwIfAborted();
    const landmark = region.landmark;
    if (!landmark) return;
    const { binary, rotors = [], styles = [] } = landmark;
    const parts = [landmark, ...rotors];
    const validPoint = (point: Position) => point?.length === 3 && point.every(Number.isFinite);
    if (!new RegExp('^' + region.level + '-landmarks-[a-f0-9]{12}[.]bin$').test(binary) ||
        !parts.every(isGeometrySize) ||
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
    // The file hash covers mesh bytes. Styles and rotor motion belong to each manifest.
    const bytes = recentLandmarks.get(binary) ?? prefetched ?? await readGeometryAsset(binary, signal);
    signal.throwIfAborted();
    // The surface and an intent prefetch may have awaited the same transfer.
    const [base, ...geometry] = decodeGeometry(recentLandmarks.get(binary) ?? bytes, parts,
        'Landmark geometry size does not match its manifest');
    rememberRecent(recentLandmarks, binary, base.positions.buffer);
    return { base, styles: landmark.styles,
        rotors: rotors.map(({ pivot, axis, speed, motion }, index) => ({
            ...geometry[index], pivot, axis, speed, ...(motion && { motion }),
        })) };
}
