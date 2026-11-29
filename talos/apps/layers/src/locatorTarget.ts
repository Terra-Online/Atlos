import L from 'leaflet';
import { REGION_DICT } from '@/data/map';
import { resolveSubregionAtLocation } from '@/services/map/subregionArea';
import type { MapScope } from '@/services/routing/mapView';
import type { LocatorPosition } from '@/store/locator';
import { isLayerLevel, readAsset, type Destination, type Portal, type Region, type RegionIndex } from './region';

export type LocatorTarget =
    | { kind: 'layers'; destination: Destination; exact: boolean }
    | { kind: 'planar'; scope: MapScope }
    | { kind: 'unresolved' };

type Location = Pick<LocatorPosition, 'mapId' | 'levelId' | 'lat' | 'lng' | 'subregionKey'>;
type PortalEdge = Pick<Portal, 'target' | 'regionKey' | 'subregion'>;
type PortalEntry = Destination & { portals: PortalEdge[] };
type Basemap = 'map01' | 'map02' | 'dung01';

const unresolved = { kind: 'unresolved' } as const;
const basemapRegions = { map01: 'Valley_4', map02: 'Wuling', dung01: 'Weekraid_1' } satisfies Record<Basemap, string>;
const isBasemap = (id: string): id is Basemap => Object.prototype.hasOwnProperty.call(basemapRegions, id);
const isPlanar = (id: string) => id.startsWith('base01');
const dijiangLevel = 'base01_lv001';
const isDijiang = (id: string) => id === 'base01' || id === dijiangLevel;
const dijiangPlanar = { kind: 'planar', scope: { regionKey: 'Dijiang', subregionKey: null } } as const;
const regionBySubregion = new Map(
    Object.entries(REGION_DICT).flatMap(([region, { subregions }]) => subregions.map((subregion) => [subregion, region] as const)),
);
const indexedLevels = new WeakMap<RegionIndex, Map<string, Destination>>();
const portalEntries = new Map<string, PortalEntry>();
const projector = {
    project: (location: L.LatLngExpression, zoom = 0) => L.CRS.Simple.latLngToPoint(L.latLng(location), zoom),
};

export const sharedOutdoorScene = (mapId: string, levelId: string): 'map01' | 'map02' | undefined => {
    const scene = levelId || mapId;
    return (scene === 'map01' || scene === 'map02') && (!mapId || mapId === scene) ? scene : undefined;
};

export const sameDestination = (a: Destination | undefined, b: Destination | undefined) =>
    Boolean(a && b && a.level === b.level && a.regionKey === b.regionKey && a.subregion === b.subregion);

const indexedDestination = (index: RegionIndex, subregion: string): Destination | undefined => {
    const regionKey = regionBySubregion.get(subregion);
    const level = index[subregion];
    return regionKey && level ? { regionKey, subregion, level } : undefined;
};

function destinationByLevel(index: RegionIndex, level: string): Destination | undefined {
    let levels = indexedLevels.get(index);
    if (!levels) {
        levels = new Map();
        for (const [subregion, indexedLevel] of Object.entries(index)) {
            const destination = indexedDestination(index, subregion);
            if (destination && !levels.has(indexedLevel)) levels.set(indexedLevel, destination);
        }
        indexedLevels.set(index, levels);
    }
    return levels.get(level);
}

const layerTarget = (destination: Destination, exact = true): LocatorTarget => ({ kind: 'layers', destination, exact });

export function resolvePlanarLocatorTarget({ mapId, levelId, lat, lng }: Location): LocatorTarget | undefined {
    const ids = [...new Set([levelId, mapId].filter(Boolean))];
    // The main deck can resolve to Layers once its index has loaded.
    if (!ids.some(isPlanar) || ids.every(isDijiang)) return;
    return Number.isFinite(lat) && Number.isFinite(lng) &&
        ids.every(isPlanar) && (ids.length === 1 || ids.includes('base01'))
        ? dijiangPlanar : unresolved;
}

export function resolveOutdoorLocatorTarget(location: Location, index: RegionIndex): LocatorTarget | undefined {
    const { mapId, levelId, lat, lng, subregionKey } = location;
    const scene = sharedOutdoorScene(mapId, levelId);
    if (!scene) return;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return unresolved;
    const regionKey = basemapRegions[scene];
    const outdoorDestination = (key: string | null | undefined) => {
        const destination = key && indexedDestination(index, key);
        return destination && destination.regionKey === regionKey && destination.level.startsWith(scene + '_lv')
            ? destination : undefined;
    };
    const destination = outdoorDestination(subregionKey)
        ?? outdoorDestination(resolveSubregionAtLocation(projector, regionKey, [lat, lng]));
    return destination ? layerTarget(destination, false) : unresolved;
}

async function readPortalEntry(level: string, signal: AbortSignal): Promise<PortalEntry | undefined> {
    signal.throwIfAborted();
    const cached = portalEntries.get(level);
    if (cached) return cached;
    if (!isLayerLevel(level)) return;

    try {
        const manifest: unknown = await (await readAsset(level + '.json', signal)).json();
        signal.throwIfAborted();
        if (!manifest || typeof manifest !== 'object') return;
        const { version, level: actual, subregion, regionKey, portals } =
            manifest as Partial<Pick<Region, 'version' | 'level' | 'subregion' | 'regionKey' | 'portals'>>;
        if (version !== 2 || actual !== level || !subregion || !regionKey ||
            regionBySubregion.get(subregion) !== regionKey || !Array.isArray(portals)) return;
        const edges = portals.flatMap((portal) => portal?.target && portal.regionKey && portal.subregion
            ? [{ target: portal.target, regionKey: portal.regionKey, subregion: portal.subregion }] : []);
        const entry = { level, subregion, regionKey, portals: edges };
        portalEntries.set(level, entry);
        return entry;
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && error.message.startsWith('Layer map data returned HTTP 404')) return;
        throw error;
    }
}

const sameSubregionPortals = (entry: PortalEntry) => entry.portals.filter((portal) =>
    portal.subregion === entry.subregion && portal.regionKey === entry.regionKey && isLayerLevel(portal.target));

async function findPortalDestination(level: string, hint: string | null | undefined, index: RegionIndex,
    current: PortalEntry | undefined, signal: AbortSignal): Promise<Destination | undefined> {
    if (current && indexedDestination(index, current.subregion) && (!hint || hint === current.subregion)
        && (current.level === level || sameSubregionPortals(current).some((portal) => portal.target === level))) {
        return { level, regionKey: current.regionKey, subregion: current.subregion };
    }

    const subregion = hint ?? (await readPortalEntry(level, signal))?.subregion;
    const start = subregion && indexedDestination(index, subregion);
    if (!start) return;
    const pending = new Set([start.level]);
    for (const next of pending) {
        signal.throwIfAborted();
        const entry = current?.level === next ? current : await readPortalEntry(next, signal);
        if (!entry || entry.subregion !== start.subregion || entry.regionKey !== start.regionKey) continue;
        for (const { target } of sameSubregionPortals(entry)) {
            if (target === level) return { ...start, level };
            pending.add(target);
        }
    }
    return undefined;
}

export async function resolveLocatorTarget(location: Location, index: RegionIndex, current: PortalEntry | undefined,
    signal: AbortSignal): Promise<LocatorTarget> {
    signal.throwIfAborted();
    const { mapId, levelId, lat, lng, subregionKey } = location;
    const ids = [...new Set([levelId, mapId].filter(Boolean))];
    if (!ids.length || !Number.isFinite(lat) || !Number.isFinite(lng)) return unresolved;

    if (ids.every(isDijiang)) {
        const destination = indexedDestination(index, 'DJ_1');
        return destination?.level === dijiangLevel ? layerTarget(destination) : dijiangPlanar;
    }
    const immediate = resolvePlanarLocatorTarget(location) ?? resolveOutdoorLocatorTarget(location, index);
    if (immediate) return immediate;

    const levels = ids.filter(isLayerLevel);
    const basemaps = ids.filter(isBasemap);
    if (levels.length > 1 || basemaps.length > 1 || levels.length + basemaps.length !== ids.length) return unresolved;
    const [level] = levels;
    const [basemap] = basemaps;
    const regionKey = basemap && basemapRegions[basemap];

    if (level) {
        const destination = destinationByLevel(index, level)
            ?? await findPortalDestination(level, subregionKey, index, current, signal);
        return destination && (!regionKey || destination.regionKey === regionKey) ? layerTarget(destination) : unresolved;
    }

    if (basemap === 'dung01') {
        const destination = indexedDestination(index, 'ES_1');
        return destination?.level === 'dung01_wrdg001' ? layerTarget(destination) : unresolved;
    }
    return unresolved;
}

export function confirmsInferredDestination(
    previous: { destination: Destination; sequence: number } | undefined, destination: Destination, sequence: number,
): boolean {
    return Boolean(previous && previous.sequence + 1 === sequence && sameDestination(previous.destination, destination));
}

export function confirmsOutdoorArrival(previous: LocatorPosition | null, destination: Destination,
    sequence: number, index: RegionIndex): boolean {
    if (!previous) return false;
    const target = resolveOutdoorLocatorTarget(previous, index);
    return target?.kind === 'layers' &&
        confirmsInferredDestination({ sequence: previous.sequence, destination: target.destination }, destination, sequence);
}
