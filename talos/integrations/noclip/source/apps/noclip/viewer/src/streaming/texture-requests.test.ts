import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { ReadyTexture } from '@endfield/noclip-format/textures';

import { TextureRequests } from './texture-requests.ts';

/** a 2048² texture: its tail holds levels 5–11, then a piece per larger level, blobs 100… coarse to fine */
const entry: ReadyTexture = {
	status: 'ready',
	kind: '2d',
	format: 'bc7-rgba-unorm',
	width: 2048,
	height: 2048,
	depthOrArrayLayers: 1,
	mipCount: 12,
	sampler: 0,
	pieces: [
		{ blob: 100, firstLevel: 5, levelCount: 7 },
		{ blob: 101, firstLevel: 4, levelCount: 1 },
		{ blob: 102, firstLevel: 3, levelCount: 1 },
		{ blob: 103, firstLevel: 2, levelCount: 1 },
		{ blob: 104, firstLevel: 1, levelCount: 1 },
		{ blob: 105, firstLevel: 0, levelCount: 1 },
	],
};

/** @returns requests over one texture, and the finest level a call asked for */
const requests = ({ blends, maxTexels = 0 }: { blends: boolean; maxTexels?: number }, texture = entry) => {
	const wanted: number[] = [];
	const made = new TextureRequests(
		{
			saturated: false,
			want: (blob) => {
				wanted.push(blob);
				return null;
			},
			markUsed: () => false,
			isReady: () => false,
			discard: () => {},
		},
		{
			streamable: () => texture,
			integrated: () => 0,
			waiting: () => false,
			blendsLevels: () => blends,
			maxTexels,
		},
	);
	const finest = (): number => {
		const level = Math.min(...wanted.map((blob) => texture.pieces[blob - 100].firstLevel));
		wanted.length = 0;
		return level;
	};
	return { made, finest, wanted };
};

it('lets memory pressure evict a direct jump that overshoots the requested mip', () => {
	const used: number[] = [];
	const requested: number[] = [];
	const ready = new Set([100, 105]);
	const stream = {
		saturated: false,
		want(blob: number) {
			requested.push(blob);
			return null;
		},
		markUsed(blob: number) {
			if (!ready.has(blob)) {
				return false;
			}
			used.push(blob);
			return true;
		},
		isReady: (blob: number) => ready.has(blob),
		discard: () => {},
	};
	const texture: ReadyTexture = { ...entry, format: 'rgba8unorm-srgb' };
	const made = new TextureRequests(stream, {
		streamable: () => texture,
		integrated: () => (ready.has(105) ? 6 : 1),
		waiting: () => false,
		blendsLevels: () => true,
		maxTexels: 0,
	});
	// the 2048 px jump includes a synthesized 512 px mip.
	made.forPixels(0, 512, 1, 1);
	assert.deepEqual(used, [100, 105]);
	assert.deepEqual(requested, []);
	used.length = 0;
	stream.saturated = true;
	made.forPixels(0, 512, 1, 1);
	assert.deepEqual(used, [100]);
	ready.delete(105);
	stream.saturated = false;
	made.forPixels(0, 512, 1, 1);
	assert.deepEqual(requested, [103]);
});

it('requests only the finest shared direct-jump piece independent of bucket order', () => {
	const { made, wanted } = requests({ blends: true }, { ...entry, format: 'rgba8unorm-srgb' });
	made.beginFrame(1);
	made.forUnseen(0, 64, 1, 8);
	made.forPixels(0, 1024, 1, 4);
	made.flush();
	assert.deepEqual(wanted, [104]);
	made.beginFrame(2);
	made.forPixels(0, 1024, 1, 4);
	made.forUnseen(0, 64, 1, 8);
	made.flush();
	assert.deepEqual(wanted, [104, 104]);
});

it('loads authored colour levels in order, including the original mip tail', () => {
	const { made, wanted } = requests({ blends: true }, {
		...entry, format: 'rgba8unorm-srgb', authoredMips: true,
	});
	made.forPixels(0, 1024, 1, 4);
	assert.deepEqual(wanted, entry.pieces.filter(p => p.firstLevel >= 1).map(p => p.blob));
});

it('promotes persistent detail during flight and restores full detail immediately on stopping', () => {
	const native = requests({ blends: true });
	const jump = requests({ blends: true }, { ...entry, format: 'rgba8unorm-srgb' });
	const request = (frame: number, cruiseTime?: number): number[] => {
		return [native, jump].map(({ made, finest }) => {
			made.beginFrame(frame);
			made.forPixels(1, 2048, 1, 1);
			made.flush({ cruiseTime });
			return finest();
		});
	};
	// Native textures need each coarser piece. Direct jumps can go straight
	// to the cruising level. Both defer the finest pieces until inspection.
	assert.deepEqual(request(1, 3000), [3, 2]);
	assert.deepEqual(request(2, 4000), [2, 2]);
	assert.deepEqual(request(3, 5000), [2, 2]);
	// the camera lost sight of it for a whole traversal.
	assert.deepEqual(request(5, 5100), [3, 2]);
	assert.deepEqual(request(6), [0, 0]);
	assert.deepEqual(request(7, 5200), [0, 0]);
});

it('merges speculative Valley tails with real samples in either order', () => {
	const { made, finest } = requests({ blends: true });
	const unseen = () => made.forUnseen(0, 4096, 1, 1, true);
	const visible = () => made.forFootprint(0, 44, 1, 0, 1);
	made.beginFrame(1);
	unseen();
	made.flush();
	assert.equal(finest(), 5);
	for (const frame of [2, 3]) {
		made.beginFrame(frame);
		if (frame === 2) unseen();
		visible();
		if (frame === 3) unseen();
		made.flush();
		assert.equal(finest(), 0);
	}
});

it('resolves sustained Valley detail in flight and resets demand after losing sight of a surface', () => {
	const { made, finest } = requests({ blends: true });
	const request = (frame: number, flyby: boolean, priority: number) => {
		made.beginFrame(frame);
		made.forPixels(1, 2048, 1, priority);
		made.flush({ cruiseTime: flyby ? frame * 300 : undefined, flyby });
		return finest();
	};
	assert.equal(request(1, false, 10), 0);
	assert.equal(request(2, true, 10), 3);
	for (let frame = 3; frame < 7; frame++) assert.equal(request(frame, true, 2400), 2);
	for (let frame = 7; frame < 10; frame++) assert.equal(request(frame, true, 2400), 1);
	assert.equal(request(10, true, 2400), 0);
	assert.equal(request(12, true, 2400), 2);
	assert.equal(request(13, false, 10), 0);
});

it('keeps near detail responsive without downloading a 2K mip for one passing sample', () => {
	const { made, finest } = requests({ blends: true });
	const ask = (frame: number, now: number, priority: number) => {
		made.beginFrame(frame);
		made.forPixels(0, 2048, 1, priority);
		made.flush({ cruiseTime: now, flyby: true });
		return finest();
	};
	assert.equal(ask(1, 0, 500), 3);
	assert.equal(ask(2, 2500, 2500), 2);
	assert.equal(ask(3, 2700, 500), 2);
	assert.equal(ask(4, 2800, 2500), 2);
	assert.equal(ask(5, 3200, 2500), 0);
});

it('does not carry fine mip demand through a fast pan onto a different view', () => {
	const { made, finest } = requests({ blends: true });
	const ask = (frame: number, now: number, lastPan?: number) => {
		made.beginFrame(frame);
		made.forPixels(0, 2048, 1, 2500);
		made.flush({ cruiseTime: now, flyby: true, lastPan });
		return finest();
	};
	assert.equal(ask(1, 0), 2);
	assert.equal(ask(2, 1300), 2);
	// The material ID can be shared by both sides of a turn.
	assert.equal(ask(3, 1600, 1500), 2);
	assert.equal(ask(4, 3100, 1500), 1);
	assert.equal(ask(5, 4100, 1500), 0);
});

it('does not promote a passing 2K sample using time spent at 512 or 1K in the Valley', () => {
	const { made, finest } = requests({ blends: true });
	const ask = (frame: number, now: number | undefined, size: number) => {
		made.beginFrame(frame);
		made.forPixels(0, size, 1, 2500);
		made.flush({ cruiseTime: now, flyby: now !== undefined });
		return finest();
	};
	assert.equal(ask(1, 0, 512), 2);
	assert.equal(ask(2, 5000, 2048), 2);
	assert.equal(ask(3, 6100, 1024), 2);
	assert.equal(ask(4, 6800, 2048), 1);
	assert.equal(ask(5, 8100, 2048), 1);
	assert.equal(ask(6, 9500, 2048), 0);
	assert.equal(ask(8, 9800, 2048), 2);
	assert.equal(ask(9, undefined, 2048), 0);
	assert.equal(ask(10, 10500, 2048), 2);
});

it('keeps fleeting distant Valley surfaces coarse but finishes persistent ones before stopping', () => {
	const { made, finest } = requests({ blends: true });
	const ask = (frame: number, now: number) => {
		made.beginFrame(frame);
		made.forPixels(0, 2048, 1, 500);
		made.flush({ cruiseTime: now, flyby: true });
		return finest();
	};
	assert.equal(ask(1, 0), 3);
	assert.equal(ask(2, 1500), 3);
	assert.equal(ask(3, 2500), 2);
	assert.equal(ask(4, 4200), 1);
	assert.equal(ask(5, 6000), 0);
});

it('requests down to the level a footprint samples, rounded as the sampler picks levels', () => {
	const nearest = requests({ blends: false });
	// one texel per pixel: 11 levels below a UV unit per pixel
	nearest.made.forFootprint(0, 44, 1, 0, 1);
	assert.equal(nearest.finest(), 0);
	// a footprint of 2.5 texels rounds to level 1, of 3 to level 2
	nearest.made.forFootprint(0, 44 - 5, 1, 0, 1);
	assert.equal(nearest.finest(), 1);
	nearest.made.forFootprint(0, 44 - 6, 1, 0, 1);
	assert.equal(nearest.finest(), 2);
	// a sampler blending two levels reads the finer of them
	const blending = requests({ blends: true });
	blending.made.forFootprint(0, 44 - 6, 1, 0, 1);
	assert.equal(blending.finest(), 1);
	// tiling packs more texels into a UV unit, and the bias stops short
	nearest.made.forFootprint(0, 44, 4, 0, 1);
	assert.equal(nearest.finest(), 2);
	nearest.made.forFootprint(0, 44, 1, 1.5, 1);
	assert.equal(nearest.finest(), 2);
	// magnified: nothing is finer than the top level
	nearest.made.forFootprint(0, 80, 1, 0, 1);
	assert.equal(nearest.finest(), 0);
});

it('gives an unseen material coarse levels only', () => {
	const { made, finest } = requests({ blends: false });
	// its size on screen asks for the top level: stopped at 256 texels
	made.forUnseen(0, 4096, 1, 1);
	assert.equal(finest(), 3);
	// two levels short of what a small one asks for
	made.forUnseen(0, 64, 1, 1);
	assert.equal(finest(), 5);
});

it('stops at the finest level a texel cap allows, whatever the view asks for', () => {
	// a 2048² texture under a 128 px cap: the finest allowed level is 4 (128 texels a side)
	const capped = requests({ blends: false, maxTexels: 128 });
	capped.made.forFootprint(0, 44, 1, 0, 1);
	assert.equal(capped.finest(), 4);
	// a use filling a million pixels asks for the top level, and the cap still holds
	capped.made.forPixels(0, 1e6, 1, 1);
	assert.equal(capped.finest(), 4);
	// an unseen material would otherwise stop at 256 px
	capped.made.forUnseen(0, 4096, 1, 1);
	assert.equal(capped.finest(), 4);
	// a texture already inside the cap streams to its top level
	const small = requests({ blends: false, maxTexels: 4096 });
	small.made.forFootprint(0, 44, 1, 0, 1);
	assert.equal(small.finest(), 0);
	// no cap at all keeps the footprint's own answer
	const uncapped = requests({ blends: false, maxTexels: 0 });
	uncapped.made.forFootprint(0, 44, 1, 0, 1);
	assert.equal(uncapped.finest(), 0);
});

it('still streams a single-level sky texture larger than the cap', () => {
	const { made, finest } = requests(
		{ blends: true, maxTexels: 96 },
		{
			...entry,
			mipCount: 1,
			pieces: [{ blob: 100, firstLevel: 0, levelCount: 1 }],
		},
	);
	made.whole(0, '2d', 1);
	assert.equal(finest(), 0);
});

it('rounds odd mip dimensions down and never refines past a coarser view request', () => {
	const { made, finest } = requests({ blends: true, maxTexels: 128 }, { ...entry, width: 2049 });
	made.whole(0, '2d', 1);
	assert.equal(finest(), 4);
	made.forPixels(0, 32, 1, 1);
	assert.equal(finest(), 5);
});
