const contentHash = 'cc416477bb5fa5bb079191fa8f8924fc';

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
]);

export function hideTerrainFace(source, level, id) {
    return level === 'map02_lv007' && source.contentHash === contentHash && yinglungPass.has(id);
}
