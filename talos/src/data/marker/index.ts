import markerTypeDict from './type.json';
import markerStats from './stats.json';
import filesData from '../files.json';
import { REGION_DICT } from '@/data/map';
import manualOverrides from './manual/overrides.json';
import { applyMarkerOverrides } from './overrides.js';
import { canonicalPointId } from './pointId';
import { decodeLookup, type Lookup } from './lookupCodec.mjs';

export interface IMarkerData {
    id: string;
    z: number;
    x: number;
    y: number;
    tier: number;
    pos: [number, number];
    subregId: string;
    type: string;
    // meta?: Record<string, any>
}

// Raw marker data from JSON (id may be number or string)
type IRawMarkerTuple = [
    id: string | number,
    z: number,
    x: number,
    y: number,
    tier: number,
    type: string | null,
];

interface IRawMarkerObject {
    id: string | number;
    z?: number;
    x?: number;
    y?: number;
    tier?: number;
    pos?: [number, number] | [number, number, number];
    subregId?: string;
    type: string | null;
}

type IRawMarkerData = IRawMarkerTuple | IRawMarkerObject;

export interface IMarkerType {
    key: string;
    noFrame?: boolean;
    subIcon?: string;
    icon?: string;
    drop?: string;
    tier?: string;
    faction?: string;
    ctgr?: string;
    rsch?: string;
    category: {
        main: string;
        sub: string;
    };
}

/**
 * Convert raw marker data to normalized format with string IDs
 * This ensures numeric IDs are converted to strings to avoid precision issues
 */
const normalizeMarker = (raw: IRawMarkerData, subregId: string): IMarkerData => {
    const rawObject = Array.isArray(raw)
        ? { id: raw[0], z: raw[1], x: raw[2], y: raw[3], tier: raw[4], type: raw[5] }
        : raw;
    const z = rawObject.z ?? rawObject.pos?.[0] ?? 0;
    const x = rawObject.x ?? rawObject.pos?.[1] ?? 0;
    const y = rawObject.y ?? rawObject.pos?.[2] ?? 0;
    const tier = rawObject.tier ?? 0;

    return {
        id: String(rawObject.id),
        z,
        x,
        y,
        tier,
        pos: [z, x],
        subregId: rawObject.subregId ?? subregId,
        type: rawObject.type ?? '',
    };
};

const modules = import.meta.glob('./data/*.json') as Record<
    string,
    () => Promise<{ default: IRawMarkerData[] }>
>;

const loadedSubregionMarksMap: Record<string, IMarkerData[]> = {};
const loadPromiseMap: Record<string, Promise<IMarkerData[]>> = {};

/**
 * 子区域到 markerData 列表的数据映射。
 * Only contains subregions that have already been loaded via loadSubregionMarkers/loadRegionMarkers.
 */
export const SUBREGION_MARKS_MAP = loadedSubregionMarksMap;

export const SUBREGION_TYPE_COUNT_MAP: Record<string, Record<string, number>> = markerStats.subregion;

function totalCounts(subregions: string[]) {
    const totals: Record<string, number> = {};
    for (const id of subregions) {
        for (const [type, count] of Object.entries(SUBREGION_TYPE_COUNT_MAP[id] ?? {}))
            totals[type] = (totals[type] ?? 0) + count;
    }
    return totals;
}

export const REGION_TYPE_COUNT_MAP = Object.fromEntries(Object.entries(REGION_DICT)
    .map(([region, config]) => [region, totalCounts(config.subregions)]));
export const WORLD_TYPE_COUNT_MAP = totalCounts(Object.keys(SUBREGION_TYPE_COUNT_MAP));

/** The catalog is a superset; user-facing types must have exported points. */
export const MARKER_TYPE_DICT: Record<string, IMarkerType> = Object.fromEntries(
    Object.entries(markerTypeDict).filter(([key]) => WORLD_TYPE_COUNT_MAP[key] > 0),
);

export const loadSubregionMarkers = async (subregionId: string): Promise<IMarkerData[]> => {
    if (loadedSubregionMarksMap[subregionId]) {
        return loadedSubregionMarksMap[subregionId];
    }

    const modulePath = `./data/${subregionId}.json`;
    const loader = modules[modulePath];
    if (!loader) {
        loadedSubregionMarksMap[subregionId] = [];
        return loadedSubregionMarksMap[subregionId];
    }

    if (!Object.prototype.hasOwnProperty.call(loadPromiseMap, subregionId)) {
        loadPromiseMap[subregionId] = loader().then((mod) => {
            const rawMarkers = mod.default || [];
            const markers = applyMarkerOverrides(
                rawMarkers.map((marker) => normalizeMarker(marker, subregionId)),
                manualOverrides,
                { subregionId },
            ).filter((marker: IMarkerData) => Object.prototype.hasOwnProperty.call(MARKER_TYPE_DICT, marker.type)) as IMarkerData[];
            loadedSubregionMarksMap[subregionId] = markers;
            return markers;
        }).catch((error: unknown) => {
            delete loadPromiseMap[subregionId];
            throw error;
        });
    }

    return loadPromiseMap[subregionId];
};

export const loadRegionMarkers = async (regionKey: string): Promise<IMarkerData[]> => {
    const subregions = REGION_DICT[regionKey]?.subregions ?? [];
    const markerGroups = await Promise.all(subregions.map((subregionId) => loadSubregionMarkers(subregionId)));
    return markerGroups.flat();
};

export const loadAllMarkers = async (): Promise<IMarkerData[]> => {
    const subregionIds = Object.keys(modules).map((key) =>
        key.replace('./data/', '').replace('.json', ''),
    );
    const markerGroups = await Promise.all(subregionIds.map((subregionId) => loadSubregionMarkers(subregionId)));
    return markerGroups.flat();
};

export const getLoadedRegionMarkers = (regionKey: string): IMarkerData[] => {
    const subregions = REGION_DICT[regionKey]?.subregions ?? [];
    return subregions.flatMap((subregionId) => loadedSubregionMarksMap[subregionId] ?? []);
};

export const getLoadedSubregionMarkers = (subregionId: string): IMarkerData[] =>
    loadedSubregionMarksMap[subregionId] ?? [];

export const getLoadedWorldMarkers = (): IMarkerData[] =>
    Object.values(loadedSubregionMarksMap).flat();

let lookupPromise: Promise<Lookup> | undefined;
const loadLookup = (): Promise<Lookup> => lookupPromise ??= import('./lookup.json').then((module) => decodeLookup(module.default)).catch((error: unknown) => {
    lookupPromise = undefined;
    throw error;
});

/** Bitmap positions use every effective raw ID, including untyped rows. */
export const getMarkerIds = async (): Promise<string[]> => Object.keys((await loadLookup()).points);

let worldTypesPromise: Promise<ReadonlyMap<string, string>> | undefined;
/** The generated representatives preserve the renderer's exact-position rule. */
export const getWorldMarkerTypes = (): Promise<ReadonlyMap<string, string>> => worldTypesPromise ??= loadLookup().then((lookup) =>
    new Map(Object.entries(lookup.representatives).flatMap(([type, ids]) => ids.map((id): [string, string] => [id, type]))),
).catch((error: unknown) => {
    worldTypesPromise = undefined;
    throw error;
});

/** Resolve a share's region before downloading its point data. */
export const getMarkerSubregion = async (pointId: string): Promise<string | null> => {
    const lookup = await loadLookup();
    const id = canonicalPointId(pointId);
    if (!Object.prototype.hasOwnProperty.call(lookup.points, id)) return null;
    return Object.prototype.hasOwnProperty.call(lookup.moved, id)
        ? lookup.moved[id]
        : lookup.subregions[lookup.points[id]];
};

export const getUniqueArchivePointId = async (typeKey: string): Promise<string | null> => {
    const lookup = await loadLookup();
    return Object.prototype.hasOwnProperty.call(lookup.archives, typeKey)
        ? lookup.archives[typeKey]
        : null;
};

export const findMarkerById = async (pointId: string): Promise<IMarkerData | null> => {
    const id = canonicalPointId(pointId);
    const lookup = await loadLookup();
    const shard = Object.prototype.hasOwnProperty.call(lookup.points, id)
        ? lookup.points[id]
        : undefined;
    if (shard === undefined) return null;
    const markers = await loadSubregionMarkers(lookup.subregions[shard]);
    return markers.find((marker) => marker.id === id) ?? null;
};

/** The guide needs one real point; preparing it must not load every region. */
export const findFirstMarkerByType = async (typeKey: string): Promise<IMarkerData | null> => {
    const lookup = await loadLookup();
    const id = Object.prototype.hasOwnProperty.call(lookup.firstTypes, typeKey)
        ? lookup.firstTypes[typeKey]
        : undefined;
    return id ? findMarkerById(id) : null;
};

export const findUniqueArchiveMarkerByType = async (typeKey: string): Promise<IMarkerData | null> => {
    const id = await getUniqueArchivePointId(typeKey);
    return id ? findMarkerById(id) : null;
};

export const DEFAULT_SUBCATEGORY_ORDER = [
    'collection',
    'archives',
    'exploration',
    'natural',
    'valuable',
    'combat',
    'npc',
    'facility',
    'mob',
    'boss',
] as const;

export const MARKER_TYPE_TREE: Record<string, IMarkerType[]> = Object.values(MARKER_TYPE_DICT).reduce(
    (acc: Record<string, IMarkerType[]>, type) => {
        const subCategory = type.category.sub;
        acc[subCategory] = acc[subCategory] || [];
        acc[subCategory].push(type);
        return acc;
    },
    {},
);

const archiveOrder = Object.keys(filesData.files.archives);
const archiveTypes = new Map(
    (MARKER_TYPE_TREE.archives ?? []).map((typeInfo) => [
        typeInfo.key,
        typeInfo,
    ]),
);
MARKER_TYPE_TREE.archives = archiveOrder
    .map((key) => archiveTypes.get(key))
    .filter((typeInfo): typeInfo is IMarkerType => Boolean(typeInfo));
