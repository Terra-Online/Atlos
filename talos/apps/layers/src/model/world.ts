import { decodeGeometry, isGeometrySize, isLayerLevel, loadRegionIndex, readAsset, readGeometryAsset, shareLoad, validConnectionSurfaces,
    type Connection, type Pending,
    type Geometry, type GeometrySize, type LandmarkSource, type Names, type Position, type TerrainSource } from './region';

export interface WorldRegion {
    level: string;
    scene: string;
    regionKey: string;
    subregion: string;
    names: Names;
    elevation: [number, number];
    portals?: Position[];
    connections?: Connection[];
    mechanismPaths?: ({ path: Position[] } | { center: Position; axis: Position; radius: number })[];
    bounds: { min: Position; max: Position };
    relief: GeometrySize;
    terrain: TerrainSource;
    landmark?: LandmarkSource['landmark'];
}

type Manifest = { version: number; binary: string; regions: WorldRegion[] };
export type WorldMode = 'dial' | 'mesh';

export function worldElevation(regions: readonly WorldRegion[]): [number, number] {
    return [Math.min(...regions.map(({ elevation }) => elevation[0])),
        Math.max(...regions.map(({ elevation }) => elevation[1]))];
}

let cache: Manifest | undefined;
const pending = new Map<string, Pending<Manifest>>();
let reliefCache: { binary: string; regions: Map<string, Geometry> } | undefined;

export const getCachedWorldManifest = () => cache;

export async function loadWorld(signal: AbortSignal): Promise<Manifest> {
    signal.throwIfAborted();
    if (cache) return cache;
    return shareLoad(pending, 'world.json', signal, readWorld);
}

async function readWorld(signal: AbortSignal): Promise<Manifest> {
    const [manifest, index] = await Promise.all([
        readAsset('world.json', signal).then((response) => response.json() as Promise<Manifest>), loadRegionIndex(signal),
    ]);
    const validSize = (size: GeometrySize) => isGeometrySize(size) && size.positions > 0 && size.indices > 0;
    if (manifest.version !== 2 || !/^world-[a-f0-9]{12}\.bin$/.test(manifest.binary) ||
        !Array.isArray(manifest.regions) || manifest.regions.length !== Object.keys(index).length ||
        new Set(manifest.regions.map(({ subregion }) => subregion)).size !== manifest.regions.length ||
        manifest.regions.some(({ level, subregion, bounds, relief, terrain, connections, portals }) =>
            !isLayerLevel(level) || index[subregion] !== level || !validSize(relief) || !validConnectionSurfaces(connections) ||
            (portals !== undefined && (!Array.isArray(portals) || !portals.every((point) =>
                Array.isArray(point) && point.length === 3 && point.every(Number.isFinite)))) ||
            !new RegExp('^' + level + '-[a-f0-9]{12}\\.bin$').test(terrain.binary) ||
            !terrain.batches.length || !terrain.batches.every(validSize) ||
            ![bounds.min, bounds.max].every((point) =>
                point.length === 3 && point.every(Number.isFinite)))) throw new Error('Unsupported diorama overview data');
    signal.throwIfAborted();
    return cache = manifest;
}

export async function loadWorldRelief(manifest: Manifest, signal: AbortSignal): Promise<Map<string, Geometry>> {
    signal.throwIfAborted();
    if (reliefCache?.binary === manifest.binary) return reliefCache.regions;
    const bytes = await readGeometryAsset(manifest.binary, signal);
    signal.throwIfAborted();
    // Another reader of the same transfer may already have decoded the relief.
    if (reliefCache?.binary === manifest.binary) return reliefCache.regions;
    const geometry = decodeGeometry(bytes, manifest.regions.map(({ relief }) => relief),
        'Diorama overview geometry size does not match its manifest');
    const regions = new Map(manifest.regions.map(({ subregion }, index) => [subregion, geometry[index]]));
    reliefCache = { binary: manifest.binary, regions };
    return regions;
}
