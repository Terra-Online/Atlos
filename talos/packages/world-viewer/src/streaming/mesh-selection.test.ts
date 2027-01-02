import assert from 'node:assert/strict';
import { it } from 'node:test';

import { type ChainDraw, ChainDrawFlags, DrawRole } from '@atlos/world-format/instances';

import { CULL_FLOATS, ROW_WORDS } from '../content/instance-rows.ts';
import { GROUP_ROWS, buildRowBounds } from '../content/row-groups.ts';
import { emptyLook } from '../looks/look.ts';
import { LazyMaterialLooks } from '../looks/material-looks.ts';
import { ParticleField } from '../particles/particle-rows.ts';
import type { ResidentInstances } from '../render/core/resident.ts';
import { sphereInPlanes } from '../render/meshes/instance-culling.ts';
import type { TextureStore } from '../render/textures/texture-store.ts';
import { Camera, type Plane } from '../scene/camera.ts';

import { MeshSelector, type MeshView } from './mesh-selection.ts';
import type { ContentItem, StreamManager } from './stream-manager.ts';
import { StreamVisibility } from './stream-visibility.ts';

const draw: ChainDraw = {
	geometry: 0, submesh: 0, material: 0, lod: 0, minSquared: 0, maxSquared: Infinity,
	flags: ChainDrawFlags.CastsCascades, role: DrawRole.Lit, sortingLayer: 0, sortingOrder: 0, particles: null,
};

function fixture(rowsF32: Float32Array<ArrayBuffer>, draws: ChainDraw[], size = 1) {
	const count = rowsF32.length / ROW_WORDS;
	const cull = new Float32Array(count * CULL_FLOATS).fill(size);
	const rows = { rowsF32, cull, runs: new Uint32Array([0, 0, count]), spins: null, rides: null };
	const resident: ResidentInstances = {
		...rows, bounds: buildRowBounds(rows), kind: 'instances', bytes: rowsF32.byteLength,
		alloc: { start: 17, count }, placements: { start: 0, count: 0 }, blockSlot: 0, origin: [0, 0, 0], floaters: null,
	};
	const looks = new LazyMaterialLooks({ entries: [{ status: 'failed' }, { status: 'failed' }] });
	Object.assign(looks.look(0), emptyLook({ drawn: true }));
	Object.assign(looks.look(1), emptyLook({ drawn: true }), { queue: 'transparent', castsShadows: false });
	// Only one resident, untextured geometry. No GPU allocation, I/O or material requests.
	const stream: Pick<StreamManager, 'get' | 'isReady' | 'want' | 'visibility'> = {
		get: () => ({ blob: 0, resident: null } as ContentItem),
		isReady: () => true,
		want: () => null,
		visibility: new StreamVisibility(),
	};
	const particles = new ParticleField({ systems: [] }, { allocateRows: () => null, freeRows() {}, writeRows() {} });
	const selector = new MeshSelector({
		// A distance-based chain always needs the CPU list, even in GPU-culling mode.
		chains: [{ flags: 0, distanceOrigin: [0, 0, 0], draws }],
		geometries: { count: 1, blob: () => 0 },
		looks,
		stream: stream as StreamManager,
		textures: {} as TextureStore,
		particles,
	});
	const layers = {
		axes: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
		layers: new Float64Array([0, 0, 0, 32, 0, 0, 0, 64, 0, 0, 0, 96, 0, 0, 0, 128]), reach: 50,
	};
	return { selector, resident, layers, particles };
}

it('lists the same visible and shadow rows as full plane tests, including GPU segment fallbacks', () => {
	const count = GROUP_ROWS * 3 + 13;
	const rowsF32 = new Float32Array(count * ROW_WORDS);
	for (let i = 0; i < count; i++) {
		// A fully inside group immediately precedes a caster-only group.
		// The last two groups straddle one plane and a corner respectively.
		const x = i >= GROUP_ROWS * 3 ? 8 + (i % 7) : 0;
		const y = i < GROUP_ROWS ? 0 : i < GROUP_ROWS * 2 ? 18 + (i % 8) : 7 + (i % 9);
		rowsF32.set([1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, 12, x, y, 12], i * ROW_WORDS);
	}
	const { selector, resident, layers } = fixture(rowsF32, [draw]);
	const planes: Plane[] = [[1, 0, 0, 10], [-1, 0, 0, 10], [0, 1, 0, 10], [0, -1, 0, 10], [0, 0, 1, 0]];
	const caster: Plane = [0, -1, 0, 20];
	const camera = new Camera();
	const ranges = [{ item: { resident } as ContentItem, first: 3, count: count - 5, fade: 47 }];
	const check = (planes: Plane[], gpuCulling: boolean) => {
		const { buckets } = selector.run(ranges, {
			planes, gpuCulling, pixelFactor: 640, viewportHeight: 720, eye: camera.position,
			minPixels: 0.1, nearDetail: false, textureBias: 0, unsupportedMaterials: true, missingContent: true,
			shadowLayers: layers, casters: { planes: [caster], layers, lights: new Float64Array() }, mips: null,
			particles: { time: 0, eye: camera.position, widthPerDepth: 1, right: camera.right(), up: camera.up(), forward: camera.forward() },
		});
		const full = new Float64Array(planes.flat());
		const visible: number[] = [], shadows: number[] = [];
		for (let i = ranges[0].first; i < ranges[0].first + ranges[0].count; i++) {
			const at = i * ROW_WORDS + 12;
			const row = ((ranges[0].fade << 24) | (resident.alloc.start + i)) >>> 0;
			if (sphereInPlanes(full, full.length, rowsF32[at], rowsF32[at + 1], rowsF32[at + 2], 1)) visible.push(row);
			else if (rowsF32[at + 1] <= 21) shadows.push(row);
		}
		assert.deepEqual(buckets.filter(b => !b.castOnly).flatMap(b => b.rows.flat()), visible);
		assert.deepEqual(buckets.filter(b => b.castOnly).flatMap(b => b.rows.flat()), shadows);
		// This chain casts into the three realtime cascades only. A non-empty
		// row prefix alone must not turn it into a static or local caster.
		for (const bucket of buckets) {
			assert.equal(bucket.casterLayers, 0b0111);
			assert.equal(bucket.casterNear, Infinity);
		}
	};
	for (const gpu of [false, true]) {
		check(planes, gpu);
		for (const aspect of [0.65, 1, 1.75]) check(camera.frustumPlanes(aspect, []), gpu);
	}
	// A water-level change can move a previously off-screen row into the view.
	resident.floaters = { rows: new Uint32Array([GROUP_ROWS]), volumes: new Uint32Array([0]) };
	rowsF32[GROUP_ROWS * ROW_WORDS + 13] = 0;
	check(planes, false);
	check(planes, true);
});

function emitters(flags: number, mixed = false) {
	const rows = new Float32Array(3 * ROW_WORDS);
	for (const [row, z] of [20, 44, 110].entries()) {
		rows.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, z, 0, 0, z], row * ROW_WORDS);
	}
	// System zero has an emitter too small to cast by the mesh-size rule.
	const { selector, resident, layers, particles } = fixture(rows, [
		{ ...draw, flags, particles: 0 },
		{ ...draw, material: 1, particles: 1 },
		{ ...draw, flags: 0, submesh: mixed ? 0 : 1 },
	], 0.1);
	const camera = new Camera();
	const view: MeshView = {
		eye: camera.position, planes: camera.frustumPlanes(1, []), pixelFactor: 100, viewportHeight: 720,
		minPixels: 0.01, nearDetail: false, textureBias: 0, unsupportedMaterials: true, missingContent: true,
		gpuCulling: false, shadowLayers: layers, casters: null, mips: null,
		particles: { time: 0, eye: camera.position, widthPerDepth: 1, right: camera.right(), up: camera.up(), forward: camera.forward() },
	};
	const live = [[[100], [101], [102]], [[201], [202], [203]]];
	particles.rows = (_block, row, system) => live[system][row];
	const select = () => selector.run([{ item: { resident } as ContentItem, first: 0, count: 3, fade: 0 }], view);
	let time = 0;
	const relist = () => selector.relistParticles({ ...view.particles, time: ++time });
	return { select, relist, live };
}

it('relists changing emitters exactly, including transparent order, disabled layers and the last shadow', () => {
	const { select, relist, live } = emitters(ChainDrawFlags.CastsCascades | ChainDrawFlags.CastsStatic);
	const selected = select();
	assert.equal(selected.particleLayers, 0b1111);
	assert.equal(selected.buckets[0].casterNear, 0);
	for (const [i, mask] of [0b1110, 0b1000, 0].entries()) {
		live[0][i] = [];
		live[1][i].push(300 + i);
		assert.equal(relist(), true);
		assert.equal(selected.particleLayers, mask);
		const snapshot = () => selected.buckets.map(({ rows, distances, bands }) => ({ rows, distances, bands }));
		const listed = structuredClone(snapshot());
		assert.deepEqual(listed[1].rows[4], [...live[1]].reverse().flat());
		select();
		assert.equal(selected.particleLayers, mask);
		assert.deepEqual(snapshot(), listed);
	}
	// A newly visible material must go through texture selection again.
	live[0][0] = [103];
	assert.equal(relist(), false);
	assert.equal(select().particleLayers, 0b1111);
});

it('does not mark excluded caster layers or erase a mesh sharing an emitter bucket', () => {
	const { select, relist, live } = emitters(ChainDrawFlags.CastsCascades, true);
	const selected = select();
	assert.equal(selected.particleLayers, 0b0111);
	const before = structuredClone(selected.buckets[0].rows);
	live[0][0] = [];
	assert.equal(relist(), false);
	assert.deepEqual(selected.buckets[0].rows, before);
	assert.equal(select().particleLayers, 0b0110);
});
