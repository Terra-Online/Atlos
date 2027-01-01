import assert from 'node:assert/strict';
import { it } from 'node:test';

import { type Chain, ChainFlags, type InstanceBlock } from '@endfield/noclip-format/instances';

import {
	assignBlockSlot,
	BLOCK_SLOT_BITS,
	buildInstanceRows,
	CULL_FLOATS,
	markBillboardRows,
	movingRows,
	rideRows,
	ROW_LOD_SIZE_MASK,
	ROW_LOD_SIZE_SHIFT,
	ROW_SPIN_BIT,
	ROW_WORDS,
	RowBillboard,
	RowKind,
	RowWord,
	turnRows,
} from './instance-rows.ts';

const block = (chains: number[], decalRows: number[] = []): InstanceBlock => ({
	origin: [0, 0, 0],
	chains: Uint32Array.from(chains),
	transforms: new Float32Array(chains.length * 12),
	bounds: new Float32Array(chains.length * 6),
	decals: {
		rows: Uint32Array.from(decalRows),
		values: Float32Array.from({ length: decalRows.length * 8 }, (_, i) => i),
	},
	spins: { rows: new Uint32Array(0), values: new Float32Array(0) },
	floaters: { rows: new Uint32Array(0), values: new Uint32Array(0) },
	rides: { rows: new Uint32Array(0), values: new Uint32Array(0) },
	paths: [],
});

it('marks the rows of billboard chains, keeping the rest of their info words', () => {
	const chain = (flags: number): Chain => ({ flags, draws: [], distanceOrigin: null });
	const chains = [
		chain(0),
		chain(ChainFlags.BillboardFacing),
		chain(ChainFlags.BillboardUpright),
		chain(ChainFlags.BillboardAxial),
	];
	const rows = buildInstanceRows(block([0, 1, 1, 2, 3]), RowKind.Detail);
	markBillboardRows(rows, chains);
	const info = Array.from({ length: 5 }, (_, i) => rows.rows[i * ROW_WORDS + 19]);
	assert.deepEqual(
		info.map((word) => word >>> 30),
		[RowBillboard.None, RowBillboard.Facing, RowBillboard.Facing, RowBillboard.Upright, RowBillboard.Axial],
	);
	assert.ok(info.every((word) => (word & 7) === RowKind.Detail));
});

it('indexes decal rows’ placements from 1 above the block slot, which a slot assignment keeps', () => {
	const rows = buildInstanceRows(block([0, 0, 0, 0], [1, 3]), RowKind.Detail);
	assignBlockSlot(rows.rows, 5);
	const words = Array.from({ length: 4 }, (_, i) => rows.rows[i * ROW_WORDS + 15]);
	assert.deepEqual(
		words.map((word) => [word & ((1 << BLOCK_SLOT_BITS) - 1), word >>> BLOCK_SLOT_BITS]),
		[
			[5, 0],
			[5, 1],
			[5, 0],
			[5, 2],
		],
	);
	assert.deepEqual(
		[...rows.placements],
		Array.from({ length: 16 }, (_, i) => i),
	);
});

it('turns spinning rows about their pivot as Unity turns, from their stored transform', () => {
	const spinning = block([0, 0]);
	// row 1: identity at (2, 0, 0), bounds centred there, spinning a quarter turn per second about +z through (1, 0, 0)
	spinning.transforms.set([1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0], 12);
	spinning.bounds.set([2, 0, 0, 0.5, 0.5, 0.5], 6);
	spinning.spins = { rows: Uint32Array.of(1), values: Float32Array.of(1, 0, 0, 0, 0, 1, Math.PI / 2) };
	const built = buildInstanceRows(spinning, RowKind.Detail);
	const f32 = new Float32Array(built.rows.buffer);
	const row = (): number[] =>
		Array.from(f32.subarray(ROW_WORDS, ROW_WORDS + 15), (v) => Math.round(v * 1e5) / 1e5 + 0);
	// Quaternion.Euler(0, 0, 90) * Vector3.right is Vector3.up
	assert.deepEqual([...built.spins!.runs], [1, 2]);
	turnRows(f32, built.spins!, 1);
	assert.equal(built.rows[RowWord.info] & ROW_SPIN_BIT, 0);
	assert.equal(built.rows[ROW_WORDS + RowWord.info] & ROW_SPIN_BIT, ROW_SPIN_BIT);
	assert.deepEqual(row(), [0, -1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 1, 1, 0]);
	// half extents stay, and turning again starts from the stored transform
	assert.deepEqual(Array.from(f32.subarray(ROW_WORDS + 16, ROW_WORDS + 19)), [0.5, 0.5, 0.5]);
	turnRows(f32, built.spins!, 4);
	assert.deepEqual(row(), [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0]);
	// rows that don't spin are left alone
	assert.deepEqual(
		Array.from(f32.subarray(0, 12)),
		Array.from({ length: 12 }, () => 0),
	);
});

it('moves riding rows along their paths from their stored place, leaving their rotation', () => {
	const riding = block([0, 0, 0]);
	// rows 1 and 2: turned a quarter about y, at (2, 0, 0) and (5, 1, 0), on two paths
	for (const [row, x, y] of [
		[1, 2, 0],
		[2, 5, 1],
	]) {
		riding.transforms.set([0, 0, 1, x, 0, 1, 0, y, -1, 0, 0, 0], row * 12);
		riding.bounds.set([x, y + 1, 0, 0.5, 0.5, 0.5], row * 6);
	}
	riding.rides = { rows: Uint32Array.of(1, 2), values: Uint32Array.of(1, 0) };
	riding.paths = [
		{ frameRate: 1, offsets: Float32Array.of(0, 0, 3) },
		{ frameRate: 1, offsets: Float32Array.of(0, 0, 0, 0, 4, 0) },
	];
	const built = buildInstanceRows(riding, RowKind.Detail);
	const f32 = new Float32Array(built.rows.buffer);
	const row = (index: number): number[] =>
		Array.from(f32.subarray(index * ROW_WORDS, index * ROW_WORDS + 15));
	assert.deepEqual([...built.rides!.runs], [1, 3]);
	rideRows(f32, built.rides!, 0.5);
	assert.deepEqual(row(1), [0, 0, 1, 2, 0, 1, 0, 2, -1, 0, 0, 0, 2, 3, 0]);
	assert.deepEqual(row(2), [0, 0, 1, 5, 0, 1, 0, 1, -1, 0, 0, 3, 5, 2, 3]);
	// moving again starts from the stored place
	rideRows(f32, built.rides!, 1);
	assert.deepEqual(row(1), [0, 0, 1, 2, 0, 1, 0, 4, -1, 0, 0, 0, 2, 5, 0]);
	assert.deepEqual(
		row(0),
		Array.from({ length: 15 }, () => 0),
	);
});

it('lists the rows that spin or ride, ascending', () => {
	const moving = block(Array.from({ length: 8 }, () => 0));
	moving.spins = { rows: Uint32Array.of(1, 6), values: new Float32Array(14) };
	assert.deepEqual([...movingRows(buildInstanceRows(moving, RowKind.Detail).spins, null)!], [1, 6]);
	moving.rides = { rows: Uint32Array.of(0, 4, 7), values: new Uint32Array(3) };
	moving.paths = [{ frameRate: 1, offsets: new Float32Array(3) }];
	const built = buildInstanceRows(moving, RowKind.Detail);
	assert.deepEqual([...movingRows(built.spins, built.rides)!], [0, 1, 4, 6, 7]);
	assert.equal(movingRows(null, null), null);
});

it('rewrites spinning rows in runs that bridge short gaps of rows holding still', () => {
	const spinning = block(Array.from({ length: 40 }, () => 0));
	const rows = [2, 3, 5, 30];
	spinning.spins = {
		rows: Uint32Array.from(rows),
		values: new Float32Array(rows.length * 7),
	};
	assert.deepEqual([...buildInstanceRows(spinning, RowKind.Detail).spins!.runs], [2, 6, 30, 31]);
});

it('packs LODGroup half-sizes into RowWord.info in lockstep with CPU cull sizes', () => {
	const withLod = block([0, 1]);
	withLod.bounds.set([0, 0, 0, 2.5, 1, 1], 0);
	withLod.bounds.set([0, 0, 0, 2.5, 1, 1], 6);
	withLod.lodGroups = {
		rows: Uint32Array.of(1),
		values: Float32Array.of(0, 0, 0, 2.418),
	};
	const built = buildInstanceRows(withLod, RowKind.Detail);
	// row 0 has no LODGroup override: info bits 4–19 stay zero and CPU cull keeps max(extent)
	assert.equal((built.rows[RowWord.info] >>> ROW_LOD_SIZE_SHIFT) & ROW_LOD_SIZE_MASK, 0);
	assert.equal(built.cull[1], 2.5);
	// row 1 has a LODGroup override: info bits 4–19 hold f16(refSize * 0.5), matching CPU cull[1]
	const info1 = built.rows[ROW_WORDS + RowWord.info];
	const halfBits = (info1 >>> ROW_LOD_SIZE_SHIFT) & ROW_LOD_SIZE_MASK;
	const decoded = new Float16Array(Uint16Array.of(halfBits).buffer)[0];
	assert.equal(info1 & 7, RowKind.Detail);
	assert.equal(built.cull[CULL_FLOATS + 1], decoded);
	assert.ok(Math.abs(decoded - 1.209) < 1e-3);
	// marking billboards preserves the packed LOD half-size
	const chains: Chain[] = [
		{ flags: 0, draws: [], distanceOrigin: null },
		{ flags: ChainFlags.BillboardFacing, draws: [], distanceOrigin: null },
	];
	markBillboardRows(built, chains);
	const marked = built.rows[ROW_WORDS + RowWord.info];
	assert.equal(marked >>> 30, RowBillboard.Facing);
	assert.equal((marked >>> ROW_LOD_SIZE_SHIFT) & ROW_LOD_SIZE_MASK, halfBits);
});
