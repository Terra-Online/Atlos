import assert from 'node:assert/strict';
import test from 'node:test';

import { place, type Marker } from '3d-data-builder/world/points';
import type { Point } from '@endfield/noclip-format/oem';

const base = { region: 'Wuling', subregion: 'WL_4', tier: 0 };
const indoor = { ...base, id: '1' };
const outdoor = { ...base, id: '2' };
const boss: Marker = { ...base, id: '68000000001', boss: true, position: [12, 0, 15] };
function entity(id: string, scene: string, level: string): Point {
  return {
    ...base,
    id,
    scene,
    level,
    position: [0, 1, 2],
    condition: null,
    drivers: [],
    locks: [{ kind: 'Quest', quests: ['unlock'], games: [] }],
    presets: [],
    unknown: [],
    source: { kind: 'interactives', path: 'client', createState: 0 },
  };
}
const entities = [entity('1', 'indie_dg007', 'indie_dg007'), entity('2', 'map02', 'map02_lv004')];

test('manual destinations use the unique outdoor placement before the scene filter and have no entity requirements', () => {
  const input = [indoor, outdoor, boss];
  const outside = place(input, entities, ['map02']);
  assert.deepEqual(
    outside.map((x) => x.id),
    ['2', boss.id],
  );
  assert.equal(outside[1].level, 'map02_lv004');
  assert.equal(outside[1].source.kind, 'marker');
  assert.deepEqual(outside[1].locks, []);
  assert.equal(outside[1].condition, null);
  assert.deepEqual(
    place(input, entities, ['indie_dg007']).map((x) => x.id),
    ['1'],
  );
  const other = entity('3', 'map02', 'map02_lv001');
  assert.throws(
    () => place([...input, { ...outdoor, id: '3' }], [...entities, other], ['indie_dg007']),
    /ambiguous/i,
  );
});

test('unknown or duplicate owners and missing manual coordinates cannot be filtered away', () => {
  assert.throws(() => place([indoor, outdoor], entities.slice(1), ['map02']), /unresolved/i);
  assert.throws(
    () => place([indoor, outdoor], [...entities, entity('1', 'map02', 'map02_lv004')], ['map02']),
    /ambiguous/i,
  );
  assert.throws(
    () => place([indoor, outdoor, { ...boss, position: undefined }], entities, ['map02']),
    /position/i,
  );
  const [corrected] = place([indoor, { ...outdoor, tier: 3, position: [2, 3, 4] }], entities, [
    'map02',
  ]);
  assert.deepEqual(corrected.position, [2, 3, 4]);
  assert.equal(corrected.tier, 3);
  assert.equal(corrected.source.kind, 'interactives');
  assert.deepEqual(corrected.locks, entities[1].locks);
  assert.deepEqual(entities[1].position, [0, 1, 2]);
});
