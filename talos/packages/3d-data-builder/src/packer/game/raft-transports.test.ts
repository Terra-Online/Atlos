import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LevelInteractive } from '3d-data-builder/formats/endfield/level-interactives';
import type { LevelSpline } from '3d-data-builder/formats/endfield/level-splines';
import type { MemoryPackValue } from '3d-data-builder/formats/endfield/memory-pack';

import { raftTransports } from '3d-data-builder/game/raft-transports';

const bits = (value: number) => {
    const view = new DataView(new ArrayBuffer(4)); view.setFloat32(0, value, true); return BigInt(view.getUint32(0, true));
};
const parameter = (key: string, type: number, value: bigint) => ({ key, type, values: [{ bits: value, text: null }] });
const rawParameter = (key: string, type: number, value: bigint) => ({ key, value: { type, valueArray: [{ valueBit64: String(value), valueString: null }] } });
const row = (id: bigint, template: string, position: [number, number, number], componentProperties: LevelInteractive['componentProperties'] = new Map()): LevelInteractive => ({
    id, template, position, rotation: [0, 0, 0], scale: [1, 1, 1], modelScale: 0, createState: 0,
    properties: [], componentProperties, isLocked: false,
});
const raftTemplate: MemoryPackValue = { componentList: [
    { $type: 'Beyond_Gameplay_InteractiveBambooRaftComponentDataForMemoryPack' },
    { $type: 'Beyond_Gameplay_CurveMoveComponentDataForMemoryPack', propertyList: [
        rawParameter('spline_id', 3, 8n), rawParameter('speed', 5, bits(2)),
        rawParameter('tween', 3, 1n), rawParameter('distance', 5, bits(8)),
    ] },
] };
const dockTemplate: MemoryPackValue = { componentList: [{
    $type: 'Beyond_Gameplay_InteractiveBambooRaftDockComponentDataForMemoryPack',
    propertyList: [rawParameter('node_index', 3, 0n)],
}] };
const spline: LevelSpline = { id: 8, position: [100, 20, 200], rotation: [0, 90, 0], closed: false,
    knots: [[0, 0, 0], [100, 0, 0]].map(position => ({ position: position as [number, number, number],
        tangentIn: [0, 0, 0], tangentOut: [0, 0, 0], rotation: [0, 0, 0, 1] })) };
const placement = (placed: LevelInteractive, template: MemoryPackValue) => ({ row: placed, template, source: 'level.json' });
const boat = placement(row(1n, 'int_bamboo_raft_v2', [100, 20, 200], new Map([[88, [parameter('speed', 5, bits(10))]]])), raftTemplate);
const first = placement(row(2n, 'int_bamboo_raft_dock', [103, 21, 200]), dockTemplate);
const last = placement(row(3n, 'int_bamboo_raft_dock', [103, 21, 100], new Map([[120, [parameter('node_index', 3, 1n)]]])), dockTemplate);

describe('authored raft transport export', () => {
    it('uses placement speed, world spline transform and distinct shore/ride positions', () => {
        const { transports, unsupported } = raftTransports([boat, first, last], new Map([[8, spline]]), 'map02_lv007');
        assert.deepEqual(unsupported, []);
        assert.equal(transports.length, 1);
        const raft = transports[0];
        assert.equal(raft.movement.speed, 10);
        assert.equal(raft.movement.rampDistance, 8);
        assert.deepEqual(raft.docks.map(dock => dock.id), ['2', '3']);
        assert.deepEqual(raft.docks[0].position, [103, 21, 200]);
        assert.deepEqual(raft.docks[0].ridePosition, [100, 20, 200]);
        assert.ok(Math.abs(raft.docks[1].ridePosition[0] - 100) < 1e-6);
        assert.ok(Math.abs(raft.docks[1].ridePosition[2] - 100) < 1e-6);
        assert.equal(raft.legs.length, 2);
        assert.deepEqual(raft.legs[1].curves[0][0], raft.legs[0].curves[0][3]);
        assert.deepEqual(raft.legs[1].curves[0][3], raft.legs[0].curves[0][0]);
        assert.ok(raft.unpricedCosts.includes('wait'));
    });

    it('does not turn an ambiguous or distant dock into a usable transfer', () => {
        const secondBoat = placement(row(4n, 'int_bamboo_raft_v2', [100, 20, 200]), raftTemplate);
        const ambiguous = raftTransports([boat, secondBoat, first, last], new Map([[8, spline]]), 'map02_lv007');
        assert.ok(ambiguous.transports.every(raft => raft.docks.length === 0 && raft.legs.length === 0));
        assert.ok(ambiguous.unsupported.some(row => row.id === '2' && row.reason.includes('several')));
        const distant = placement(row(5n, 'int_bamboo_raft_dock', [1000, 20, 200]), dockTemplate);
        const result = raftTransports([boat, first, distant], new Map([[8, spline]]), 'map02_lv007');
        assert.deepEqual(result.transports[0].legs, []);
        assert.ok(result.unsupported.some(row => row.id === '5' && row.reason.includes('no nearby')));
    });

    it('retains an explicit unresolved record when a referenced spline is absent', () => {
        const result = raftTransports([boat], new Map(), 'map02_lv007');
        assert.deepEqual(result.transports, []);
        assert.deepEqual(result.unsupported, [{ id: '1', template: 'int_bamboo_raft_v2', reason: 'raft spline 8 unavailable' }]);
    });
});
