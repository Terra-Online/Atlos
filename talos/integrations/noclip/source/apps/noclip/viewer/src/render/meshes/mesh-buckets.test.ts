import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { GeometryTable } from '@endfield/noclip-format/geometry-table';
import { type Chain, DrawRole } from '@endfield/noclip-format/instances';

import { LazyMaterialLooks } from '../../looks/material-looks.ts';

import { BUCKET_LIFETIME, MeshBuckets } from './mesh-buckets.ts';

const geometryTable = (blobs: readonly (number | null)[]): GeometryTable => ({
	count: blobs.length,
	blob: (id) => blobs[id] ?? null,
	entry: () => {
		throw new Error('unexpected entry read');
	},
});

const draw = (geometry: number, material: number) => ({
	lod: 0,
	minSquared: 0,
	maxSquared: Infinity,
	geometry,
	submesh: 0,
	material,
	flags: 0,
	role: DrawRole.Lit,
	sortingLayer: 0,
	sortingOrder: 0,
	particles: null,
});

it('drops draws whose geometry was not converted and skips their stand-in boxes', () => {
	const chains: Chain[] = [
		{ flags: 0, distanceOrigin: null, draws: [draw(0, 0)] },
		{ flags: 0, distanceOrigin: null, draws: [draw(1, 0)] },
	];
	const buckets = new MeshBuckets({
		chains,
		geometries: geometryTable([null, 42]),
		looks: new LazyMaterialLooks({ entries: [{ status: 'failed' }] }),
		stream: { get: () => undefined },
	});
	assert.equal(buckets.slots(0).length, 0);
	assert.equal(buckets.drawsBox(0), false);
	assert.equal(buckets.slots(1).length, 1);
	assert.equal(buckets.drawsBox(1), true);
});

it('keeps revived mesh buckets and drops their stale siblings during a sweep', () => {
	const buckets = new MeshBuckets({
		chains: [{ flags: 0, distanceOrigin: null, draws: [draw(0, 0)] }],
		geometries: geometryTable([42]),
		looks: new LazyMaterialLooks({ entries: [{ status: 'failed' }] }),
		stream: { get: (blob) => ({ blob, resident: null }) },
	});
	const [slot] = buckets.slots(0);
	const first = buckets.bucketOf(slot, 0);
	const other = buckets.bucketOf(slot, 1);
	first.frame = other.frame = 1;
	const start = 2 * BUCKET_LIFETIME;
	buckets.prune(start);
	assert.equal(slot.buckets[0], null);
	assert.equal(slot.buckets[1], other);
	other.frame = start + 1;
	const fresh = buckets.bucketOf(slot, 0);
	fresh.frame = start + 1;
	for (let frame = start + 1; frame <= start + BUCKET_LIFETIME; frame++) buckets.prune(frame);
	assert.equal(slot.buckets[0], fresh);
	assert.equal(slot.buckets[1], other);
	for (let frame = start + BUCKET_LIFETIME + 1; frame < start + 3 * BUCKET_LIFETIME; frame++) buckets.prune(frame);
	assert.equal(slot.buckets[0], null);
	assert.equal(slot.buckets[1], null);
});
