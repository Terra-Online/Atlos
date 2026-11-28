import { isLayerLevel, loadRegionIndex, readAsset, readGeometryAsset, type Geometry, type GeometrySize,
    type LandmarkSource, type Names, type Position, type TerrainSource } from './region';

export interface WorldRegion {
    level: string;
    scene: string;
    regionKey: string;
    subregion: string;
    names: Names;
    elevation: [number, number];
    bounds: { min: Position; max: Position };
    relief: GeometrySize;
    terrain: TerrainSource;
    landmark?: LandmarkSource['landmark'];
}

type Manifest = { version: number; binary: string; regions: WorldRegion[] };
export type WorldMode = 'dial' | 'mesh';

let cache: Manifest | undefined;
let reliefCache: { binary: string; regions: Map<string, Geometry> } | undefined;

export async function loadWorld(signal: AbortSignal): Promise<Manifest> {
    signal.throwIfAborted();
    if (cache) return cache;
    const [manifest, index]: [Manifest, Awaited<ReturnType<typeof loadRegionIndex>>] = await Promise.all([
        readAsset('world.json', signal).then((response) => response.json()), loadRegionIndex(signal),
    ]);
    const validSize = (size: GeometrySize) => [size.positions, size.indices].every((count) =>
        Number.isSafeInteger(count) && count > 0 && count % 3 === 0);
    if (manifest.version !== 2 || !/^world-[a-f0-9]{12}\.bin$/.test(manifest.binary) ||
        !Array.isArray(manifest.regions) || manifest.regions.length !== Object.keys(index).length ||
        new Set(manifest.regions.map(({ subregion }) => subregion)).size !== manifest.regions.length ||
        manifest.regions.some(({ level, subregion, bounds, relief, terrain }) =>
            !isLayerLevel(level) || index[subregion] !== level || !validSize(relief) ||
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
    let offset = 0;
    const read = ({ positions, indices }: GeometrySize): Geometry => {
        const geometry = {
            positions: new Float32Array(bytes, offset, positions),
            indices: new Uint32Array(bytes, offset + positions * 4, indices),
        };
        offset += (positions + indices) * 4;
        return geometry;
    };
    const regions = new Map(manifest.regions.map(({ subregion, relief }) => [subregion, read(relief)]));
    if (offset !== bytes.byteLength) throw new Error('Diorama overview geometry size does not match its manifest');
    reliefCache = { binary: manifest.binary, regions };
    return regions;
}
