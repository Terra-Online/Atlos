export const gridVersion = 2;
export const cellSize = 2;
export const tileSize = 256;
export const tileSpan = cellSize * tileSize;

type TileBounds = readonly [minX: number, minZ: number, maxX: number, maxZ: number];

export type Scene = {
    id: string;
    mapId: string;
    levelId: string;
    subregion: string;
    floor: number;
    tileBounds: TileBounds;
};

// Bayes's frozen sceneRegistry.v1.json, reduced to the supported floors and
// inclusive tile bounds. Requests outside these bounds return 404, not 204.
const levels: Record<string, { subregion: string; floors: number[]; tileBounds: TileBounds }> = {
    map01_lv001: { subregion: 'VL_1', floors: [-2, -1, 0, 1, 2], tileBounds: [-2, -2, 0, 0] },
    map01_lv002: { subregion: 'VL_2', floors: [-1, 0], tileBounds: [-2, -1, -2, 0] },
    map01_lv003: { subregion: 'VL_3', floors: [-2, -1, 0], tileBounds: [0, -2, 0, -1] },
    map01_lv005: { subregion: 'VL_5', floors: [-1, 0, 1], tileBounds: [0, -2, 1, 0] },
    map01_lv006: { subregion: 'VL_6', floors: [-1, 0, 1, 2], tileBounds: [0, 0, 1, 1] },
    map01_lv007: { subregion: 'VL_7', floors: [-1, 0, 1], tileBounds: [-1, 0, 0, 1] },
    map02_lv001: { subregion: 'WL_1', floors: [0], tileBounds: [-3, -5, -2, -2] },
    map02_lv002: { subregion: 'WL_2', floors: [-4, -3, -2, -1, 0, 1], tileBounds: [-4, -2, -1, 0] },
    map02_lv003: { subregion: 'WL_3', floors: [-1, 0, 1, 2], tileBounds: [-2, -4, -1, -2] },
    map02_lv004: { subregion: 'WL_4', floors: [-1, 0], tileBounds: [-5, -4, -3, -2] },
    map02_lv005: { subregion: 'WL_5', floors: [-2, -1, 0], tileBounds: [-2, -2, 0, -1] },
    map02_lv006: { subregion: 'WL_6', floors: [0], tileBounds: [-1, -5, 1, -3] },
    map02_lv007: { subregion: 'WL_7', floors: [-1, 0], tileBounds: [-3, 0, -1, 1] },
    map02_lv008: { subregion: 'WL_8', floors: [-2, -1, 0], tileBounds: [-2, 1, 0, 3] },
    map02_lv009: { subregion: 'WL_9', floors: [-2, -1, 0, 1], tileBounds: [-1, 0, 0, 1] },
    map02_lv010: { subregion: 'WL_10', floors: [-1, 0, 1, 2], tileBounds: [0, 0, 3, 3] },
    map02_lv011: { subregion: 'WL_11', floors: [0, 1, 2, 3, 4, 5, 6], tileBounds: [-5, -5, -3, -3] },
    indie_dg016: { subregion: 'WL_16', floors: [-1, 0, 1], tileBounds: [-1, -1, 0, 0] },
    dung01_wrdg001: { subregion: 'ES_1', floors: [-3, -2, -1, 0, 1], tileBounds: [-1, -1, 0, 0] },
    base01_lv001: { subregion: 'DJ_1', floors: [0], tileBounds: [-1, -1, 0, 0] },
    indie_dg005: { subregion: 'WL_2', floors: [0], tileBounds: [-4, -2, -1, 0] },
    indie_dg007: { subregion: 'WL_4', floors: [0, 1, 2, 3, 4], tileBounds: [-1, -2, 1, 0] },
};

const sceneId = (levelId: string, floor: number) => floor === 0 ? levelId : `${levelId}.f${floor}`;
const scenes = new Map<string, Scene>();
const planarScenes = new Map<string, Scene[]>();

for (const [levelId, { subregion, floors, tileBounds }] of Object.entries(levels)) {
    const mapId = levelId.startsWith('indie_') ? levelId : levelId.split('_')[0];
    for (const floor of floors) {
        const id = sceneId(levelId, floor);
        const scene = { id, mapId, levelId, subregion, floor, tileBounds };
        scenes.set(id, scene);
        const key = sceneId(subregion, floor);
        const choices = planarScenes.get(key) ?? [];
        choices.push(scene);
        planarScenes.set(key, choices);
    }
}

export const noScenes: readonly Scene[] = [];
export const getHeatmapScene = (levelId: string, floor: number): Scene | undefined => scenes.get(sceneId(levelId, floor));
export const getPlanarHeatmapScenes = (subregion: string, floor: number): readonly Scene[] =>
    planarScenes.get(sceneId(subregion, floor)) ?? noScenes;

const regionScenes = new Map<string, readonly Scene[]>();

export function getRegionPlanarHeatmapScenes(subregions: readonly string[], floor: number): readonly Scene[] {
    const key = `${subregions.join(',')}:${floor}`;
    const cached = regionScenes.get(key);
    if (cached) return cached;
    const matches = subregions.flatMap((subregion) => getPlanarHeatmapScenes(subregion, floor));
    const result = matches.length ? matches : noScenes;
    regionScenes.set(key, result);
    return result;
}
