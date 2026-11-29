// Disconnected collision strips above Yinglung Pass. Each selected component
// stays within this level and has no portal out to a landing or a larger surface.
const yinglungPass = new Set([
    '164074360_NavMeshChunkData.asset/2/0',
    '164074360_NavMeshChunkData.asset/2/1',
    '164008827_NavMeshChunkData.asset/5/0',
    '164008827_NavMeshChunkData.asset/5/1',
    '164008827_NavMeshChunkData.asset/10/0',
    '164008827_NavMeshChunkData.asset/10/1',
    '164008827_NavMeshChunkData.asset/10/2',
    '164008827_NavMeshChunkData.asset/10/3',
    '164008827_NavMeshChunkData.asset/10/4',
    '164008827_NavMeshChunkData.asset/1/33',
    '164041595_NavMeshChunkData.asset/10/0',
    '164041595_NavMeshChunkData.asset/10/1',
    '164041595_NavMeshChunkData.asset/11/8',
    '164041595_NavMeshChunkData.asset/11/9',
    '164172673_NavMeshChunkData.asset/0/0',
    '164172673_NavMeshChunkData.asset/5/0',
    '164041601_NavMeshChunkData.asset/20/1',
    '164205441_NavMeshChunkData.asset/20/25',
    '21474836480_164270974_NavMeshChunkData.asset/8/0',
    '21474836480_164270974_NavMeshChunkData.asset/8/1',
    '21474836480_164270974_NavMeshChunkData.asset/8/2',
]);

const overrides = {
    base01_lv001: {
        contentHash: '23821a7611be5c0478dc4695d96fd74a',
        // Four upper fragments above the playable Working Sector surface.
        faces: new Set([
            '2_163877767_NavMeshChunkData.asset/14/0',
            '2_163877767_NavMeshChunkData.asset/14/1',
            '2_163877767_NavMeshChunkData.asset/19/1',
            '2_163877768_NavMeshChunkData.asset/15/0',
        ]),
    },
    map02_lv001: {
        contentHash: 'cc416477bb5fa5bb079191fa8f8924fc',
        // This detached 303 m patch sits above Jingyu Valley's landings.
        faces: new Set(['163353464_NavMeshChunkData.asset/23/0']),
    },
    map02_lv002: {
        contentHash: 'cc416477bb5fa5bb079191fa8f8924fc',
        // A disconnected patch opposite the Yinglung Pass crossing, with no portal or landing nearby.
        faces: new Set([
            '164008831_NavMeshChunkData.asset/13/3',
            '164008831_NavMeshChunkData.asset/13/6',
            '164008831_NavMeshChunkData.asset/14/5',
            '164008831_NavMeshChunkData.asset/14/6',
            '164008831_NavMeshChunkData.asset/14/7',
            '164008831_NavMeshChunkData.asset/19/0',
            '164008831_NavMeshChunkData.asset/19/1',
            '164008831_NavMeshChunkData.asset/19/2',
            '164008831_NavMeshChunkData.asset/19/3',
            '164008831_NavMeshChunkData.asset/19/4',
        ]),
    },
    map02_lv007: { contentHash: 'cc416477bb5fa5bb079191fa8f8924fc', faces: yinglungPass },
    dung01_wrdg001: {
        contentHash: '23821a7611be5c0478dc4695d96fd74a',
        // These detached slivers have no external navigation edge or authored traversal anchor.
        // Some adjacent tiles link only the polygons within the same sliver.
        faces: new Set([
            '163713934_NavMeshChunkData.asset/21/0',
            '163713934_NavMeshChunkData.asset/22/0',
            '163746699_NavMeshChunkData.asset/7/0',
            '163746699_NavMeshChunkData.asset/8/0',
            '163779459_NavMeshChunkData.asset/9/0',
            '163779460_NavMeshChunkData.asset/5/0',
            '163779460_NavMeshChunkData.asset/5/1',
            '163779460_NavMeshChunkData.asset/5/2',
            '163779460_NavMeshChunkData.asset/6/0',
            '163779460_NavMeshChunkData.asset/6/1',
            '163779460_NavMeshChunkData.asset/6/2',
            '163779460_NavMeshChunkData.asset/6/3',
            '163779462_NavMeshChunkData.asset/1/1',
            '163779462_NavMeshChunkData.asset/1/14',
            '163779462_NavMeshChunkData.asset/6/0',
            '163779462_NavMeshChunkData.asset/6/1',
            '163779462_NavMeshChunkData.asset/6/6',
            '163779462_NavMeshChunkData.asset/6/7',
            '163779462_NavMeshChunkData.asset/10/0',
            '163779462_NavMeshChunkData.asset/15/0',
            '163779462_NavMeshChunkData.asset/15/1',
            '163779462_NavMeshChunkData.asset/15/2',
            '163812230_NavMeshChunkData.asset/23/17',
            '163812230_NavMeshChunkData.asset/24/5',
            '163845006_NavMeshChunkData.asset/15/0',
            '163845006_NavMeshChunkData.asset/16/0',
            '163877765_NavMeshChunkData.asset/7/5',
            '163877765_NavMeshChunkData.asset/12/0',
            '163943301_NavMeshChunkData.asset/22/0',
            '163943301_NavMeshChunkData.asset/23/0',
        ]),
    },
    indie_dg016: {
        contentHash: '23821a7611be5c0478dc4695d96fd74a',
        // Unpaired tile edges on isolated fragments above Suiming's traversable terrain.
        faces: new Set([
            '163779461_NavMeshChunkData.asset/17/0',
            '163779461_NavMeshChunkData.asset/17/1',
            '163779464_NavMeshChunkData.asset/22/3',
            '163779461_NavMeshChunkData.asset/13/0',
        ]),
    },
};

export function hideTerrainFace(source, level, id) {
    const override = overrides[level];
    return override !== undefined && override.contentHash === source.contentHash && override.faces.has(id);
}
