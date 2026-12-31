import assert from 'node:assert/strict';
import { test } from 'node:test';
import { terminalNavigationAssets } from '@endfield/game-data/game/navigation-state';
const buckets = (n: number) => Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`bucket${i}`, i ? 0 : n]));
test('selects one authored terminal variant per chunk and rejects missing assets', () => {
    const state = {
        surfTileIDToSceneStateBucketsMask: [['1', buckets(31)]],
        surfTileIDToSceneStateBucketsSet: [['1', [buckets(10), buckets(21)]]],
        strongholdToSurfTileID: [],
        poiToSurfTileID: [['site', [[0, []], [4, ['2']]]]],
    };
    const names = ['1_NavMeshChunkData.asset', '10_1_NavMeshChunkData.asset', '21_1_NavMeshChunkData.asset', '2_NavMeshChunkData.asset', '5497558138880_2_NavMeshChunkData.asset'];
    assert.deepEqual(terminalNavigationAssets(names, state, buckets(842)), ['10_1_NavMeshChunkData.asset', '5497558138880_2_NavMeshChunkData.asset']);
    assert.equal(terminalNavigationAssets(names, state, buckets(31))[0], '1_NavMeshChunkData.asset');
    assert.throws(() => terminalNavigationAssets(names.slice(0, -1), state, buckets(842)), /Missing terminal/);
});
