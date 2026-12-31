import assert from 'node:assert/strict';
import { it } from 'node:test';

import type { DepthSample } from '../render/meshes/depth-pyramid.ts';
import { Camera } from '../scene/camera.ts';

import { StreamVisibility } from './stream-visibility.ts';

const sample = (camera: Camera, time: number): DepthSample => {
	const matrix = new Float32Array(16);
	camera.writeViewProjection(1, matrix);
	return {
		matrix,
		eye: [...camera.position],
		time,
		depth: new Float32Array(16 * 16).fill(camera.near / 20),
		width: 16,
		height: 16,
		sourceWidth: 128,
		sourceHeight: 128,
		blockSize: 8,
	};
};

it('recognizes only telephoto zoom-in gestures, even without GPU visibility feedback', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	visibility.update(camera, undefined, false, 10);
	camera.fovY = 2 * Math.atan(12 / 28);
	visibility.update(camera, undefined, false, 20);
	assert.equal(visibility.lastZoom, -Infinity);
	camera.fovY = 2 * Math.atan(12 / 160);
	visibility.update(camera, undefined, false, 30);
	visibility.update(camera, undefined, false, 40);
	assert.equal(visibility.lastZoom, 30);
	camera.fovY = 2 * Math.atan(12 / 80);
	visibility.update(camera, undefined, false, 50);
	assert.equal(visibility.lastZoom, -Infinity);
});

it('uses a complete nearer depth footprint and drops stale samples after turns or moves', () => {
	const camera = new Camera();
	camera.position = [100, 0, 20];
	const visibility = new StreamVisibility();
	const depth = sample(camera, 100);
	visibility.update(camera, depth, true, 110);
	assert.equal(visibility.hidden(100, 0, 60, 1), true);
	assert.equal(visibility.hidden(100, 0, 35, 1), false);
	assert.equal(visibility.boundsHidden([98, -1, 59], [102, 1, 62]), true);
	const opening = sample(camera, 200);
	opening.depth[8 * 16 + 8] = 0;
	visibility.update(camera, opening, true, 210);
	assert.equal(visibility.hidden(100, 0, 60, 1), false);
	camera.yaw = Math.PI / 2;
	visibility.update(camera, depth, true, 250);
	assert.equal(visibility.hidden(100, 0, 60, 1), false);
	camera.yaw = 0;
	camera.fovY += 0.1;
	visibility.update(camera, depth, true, 260);
	assert.equal(visibility.hidden(100, 0, 60, 1), false);
	camera.fovY -= 0.1;
	visibility.update(camera, depth, false, 600);
	assert.equal(visibility.hidden(100, 0, 60, 1), false);
	camera.position = [120, 0, 20];
	visibility.update(camera, depth, false, 150);
	assert.equal(visibility.hidden(100, 0, 60, 1), false);
});

it('does not let a sky gap outside a sphere silhouette expose the hidden mesh', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	const gap = sample(camera, 100);
	// A large off-centre sphere reaches cell 13 at its tangent. A cube of
	// the same half extent reaches cell 14 with its near corner.
	gap.depth[8 * 16 + 14] = 0;
	visibility.update(camera, gap, false, 110);
	assert.equal(visibility.hidden(18, 0, 100, 20), true);
	assert.equal(visibility.boundsHidden([-2, -20, 80], [38, 20, 120]), false);
	const visible = sample(camera, 130);
	visible.depth[8 * 16 + 13] = 0;
	visibility.update(camera, visible, false, 140);
	assert.equal(visibility.hidden(18, 0, 100, 20), false);
});

it('revisits a stopped camera before going idle even when the scene revision is unchanged', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	camera.position = [300, 200, 100];
	visibility.update(camera, undefined, false, 10, undefined, 1);
	assert.equal(visibility.cruising, false);
	camera.position[0] += 1;
	visibility.update(camera, undefined, false, 50, undefined, 1);
	assert.equal(visibility.cruising, true);
	visibility.update(camera, undefined, false, 205, undefined, 1);
	assert.equal(visibility.cruising, false);
	assert.equal(visibility.awaitingFeedback, true);
	visibility.update(camera, undefined, false, 500, undefined, 1);
	assert.equal(visibility.awaitingFeedback, false);
	camera.position[0] += 0.8;
	visibility.update(camera, undefined, false, 710, undefined, 1);
	assert.equal(visibility.cruising, true);
});

it('treats rapid pans as motion, including across the yaw seam, and refines again after stopping', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	const pan = (time: number, yaw: number) => {
		camera.yaw = yaw;
		visibility.update(camera, undefined, false, time, undefined, 1);
		return visibility.cruising;
	};
	assert.equal(pan(10, Math.PI), false);
	assert.equal(pan(45, -Math.PI + 0.001), false);
	assert.equal(pan(75, 0), true);
	assert.equal(pan(110, 0), true);
	assert.equal(pan(275, 0), false);
});

it('waits for all mip offsets after a view change but cannot stall on partial or missing readbacks', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	const update = (now: number, revision: number) => {
		visibility.update(camera, undefined, false, now, undefined, revision);
	};
	const partial = { coverage: () => 'pending' as const };
	update(10, 1);
	update(400, 1);
	assert.equal(visibility.reviewMips(partial, 400), true);
	assert.equal(visibility.awaitingFeedback, true);
	update(600, 1);
	assert.equal(visibility.reviewMips({ coverage: () => 'complete' }, 600), true);
	assert.equal(visibility.awaitingFeedback, false);
	camera.yaw += 1;
	update(700, 1);
	update(1100, 1);
	assert.equal(visibility.reviewMips(partial, 1100), true);
	update(1700, 1);
	assert.equal(visibility.reviewMips(partial, 1700), false);
	assert.equal(visibility.awaitingFeedback, false);
	update(1800, 2);
	update(2200, 2);
	assert.equal(visibility.reviewMips({ coverage: () => 'unavailable' }, 2200), false);
	assert.equal(visibility.reviewMips(null, 2200), false);
	assert.equal(visibility.awaitingFeedback, false);
});

it('reviews resident content again after a stationary viewport or scene change', () => {
	const camera = new Camera();
	camera.position = [100, 0, 20];
	const visibility = new StreamVisibility();
	const depth = sample(camera, 500);
	const mips = { coverage: (since: number) => since < 550 ? 'complete' as const : 'pending' as const };
	visibility.update(camera, depth, false, 510, undefined, 3);
	assert.ok(visibility.hidden(100, 0, 60, 1));
	assert.ok(visibility.reviewMips(mips, 520));
	visibility.invalidate();
	visibility.update(camera, depth, false, 530, undefined, 3);
	assert.ok(visibility.hidden(100, 0, 60, 1));
	visibility.invalidate(550);
	visibility.update(camera, depth, false, 560, undefined, 3);
	assert.equal(visibility.hidden(100, 0, 60, 1), false);
	visibility.update(camera, undefined, false, 920, undefined, 3);
	assert.ok(visibility.reviewMips(mips, 920));
	assert.ok(visibility.awaitingFeedback);
	visibility.update(camera, sample(camera, 930), false, 940, undefined, 3);
	assert.ok(visibility.hidden(100, 0, 60, 1));
	assert.ok(visibility.reviewMips({ coverage: () => 'complete' }, 940));
	assert.equal(visibility.awaitingFeedback, false);
});

it('keeps an offscreen caster over a visible receiver while rejecting shadows outside the footprint', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	const axes = new Float64Array([1, 0, 0, 0, 0, 1, 0, -1, 0]);
	const shadows = { axes, layers: new Float64Array([0, 0, 0, 830]), reach: 1500 };
	visibility.update(camera, sample(camera, 200), true, 210, shadows);
	assert.equal(visibility.castsIntoView(0, 100, 18, 1), true);
	assert.equal(visibility.castsIntoView(0, 100, 48, 1), false);
	assert.equal(visibility.castsIntoView(0, -100, 18, 1), false);
	assert.equal(visibility.castsIntoView(80, 100, 18, 1), false);
	const window = sample(camera, 230);
	window.depth[8 * 16] = 0;
	visibility.update(camera, window, false, 235, shadows);
	assert.equal(visibility.castsIntoView(-100, 100, 200, 1), true);
	assert.equal(visibility.castsIntoView(100, 100, 200, 1), false);
	// The leftmost column sees a receiver at (-390, 0, 700), but
	// (-430, 0, 805) is outside the 830 m sphere despite Z < 830.
	assert.equal(visibility.castsIntoView(-390, 100, 700, 1), true);
	assert.equal(visibility.castsIntoView(-430, 100, 805, 1), false);
	visibility.update(camera, undefined, false, 260, shadows);
	assert.equal(visibility.castsIntoView(-430, 100, 805, 1), true);
});

it('waits for depth after a cached foreground upload even when the network is already idle', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	visibility.update(camera, null, true, 0, undefined, 1);
	const gap = sample(camera, 390);
	gap.depth[8 * 16 + 8] = 0;
	visibility.update(camera, gap, false, 400, undefined, 2);
	visibility.update(camera, gap, false, 600, undefined, 2);
	assert.equal(visibility.pending, true);
	assert.equal(visibility.skyVisible, false);
	visibility.update(camera, sample(camera, 710), false, 720, undefined, 2);
	assert.equal(visibility.pending, false);
	assert.equal(visibility.skyVisible, false);
	assert.equal(visibility.awaitingFeedback, false);
});

it('delays sky through small loading gaps, but admits a clear skyline and a real window', () => {
	const camera = new Camera();
	const gap = (time: number, cells = 1) => {
		const depth = sample(camera, time);
		depth.depth.fill(0, 0, cells);
		return depth;
	};
	const open = () => {
		const visibility = new StreamVisibility('map01', 400);
		visibility.update(camera, null, true, 0);
		visibility.update(camera, gap(220), true, 240);
		visibility.update(camera, gap(430), true, 450);
		assert.equal(visibility.pending, false);
		assert.equal(visibility.skyVisible, false);
		assert.equal(visibility.awaitingFeedback, true);
		return visibility;
	};
	const wall = open();
	wall.update(camera, sample(camera, 670), false, 680);
	assert.equal(wall.skyVisible, false);
	assert.equal(wall.awaitingFeedback, false);
	const window = open();
	window.update(camera, gap(570), false, 590);
	assert.equal(window.skyVisible, true);
	const skyline = open();
	skyline.update(camera, gap(490, 20), true, 500);
	assert.equal(skyline.skyVisible, true);
	const slow = open();
	slow.update(camera, gap(1190), true, 1200);
	assert.equal(slow.skyVisible, true);
});

it('does not download a panorama through a loading cabin roof but still shows real windows', () => {
	const camera = new Camera();
	const opening = (time: number) => {
		const frame = sample(camera, time);
		frame.depth.fill(0, 0, 64);
		return frame;
	};
	const view = () => {
		const visibility = new StreamVisibility('base01_lv001', 1050);
		visibility.update(camera, null, true, 0);
		visibility.update(camera, opening(800), true, 810);
		visibility.update(camera, opening(1240), true, 1250);
		assert.equal(visibility.pending, false);
		assert.equal(visibility.skyVisible, false);
		assert.equal(visibility.awaitingFeedback, true);
		return visibility;
	};
	const cabin = view();
	cabin.update(camera, sample(camera, 1900), false, 1910);
	assert.equal(cabin.skyVisible, false);
	assert.equal(cabin.awaitingFeedback, false);
	const window = view();
	window.update(camera, opening(1300), false, 1310);
	assert.equal(window.skyVisible, true);
	const slow = view();
	slow.update(camera, opening(2610), true, 2620);
	assert.equal(slow.skyVisible, true);
});

it('does not stretch brief gaps across repeated traversals of the same depth sample', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	const sky = (time: number) => {
		const gap = sample(camera, time);
		gap.depth[2] = 0;
		return gap;
	};
	visibility.update(camera, null, true, 0, undefined, 1);
	visibility.update(camera, sample(camera, 480), false, 500, undefined, 1);
	// Two readbacks saw a gap 97 ms apart. The next CPU tick is still
	// looking at the second result when the wall becomes visible again.
	const second = sky(5361);
	visibility.update(camera, sky(5264), false, 5357, undefined, 1);
	visibility.update(camera, second, false, 5454, undefined, 1);
	visibility.update(camera, second, false, 5502, undefined, 1);
	assert.equal(visibility.skyVisible, false);
	visibility.update(camera, sample(camera, 5457), false, 5552, undefined, 1);
	assert.equal(visibility.skyVisible, false);
	visibility.update(camera, sky(5600), false, 5680, undefined, 1);
	visibility.update(camera, sky(5770), false, 5850, undefined, 1);
	assert.equal(visibility.skyVisible, true);
});

it('limits near prefetch in a settled Dijiang room and restores it on motion or a gap', () => {
	const camera = new Camera();
	const ship = new StreamVisibility('base01_lv001');
	const field = new StreamVisibility('map02_lv002');
	const wall = sample(camera, 500);
	wall.depth.fill(camera.near / 4);
	for (const vis of [ship, field]) {
		vis.update(camera, null, true, 0, undefined, 1);
		vis.update(camera, wall, false, 510, undefined, 1);
	}
	assert.equal(ship.nearPrefetch, ship.horizon);
	assert.ok(ship.nearPrefetch < 16);
	assert.equal(field.nearPrefetch, 16);
	camera.position[0] += 1;
	ship.update(camera, wall, false, 525, undefined, 1);
	assert.equal(ship.nearPrefetch, 16);
	const window = sample(camera, 840);
	window.depth.fill(camera.near / 4);
	window.depth[0] = 0;
	ship.update(camera, window, false, 850, undefined, 1);
	assert.equal(ship.nearPrefetch, 16);
});

it('checks a ship window against the planet shell only while the depth result is trustworthy', () => {
	const camera = new Camera();
	const ship = new StreamVisibility('base01_lv001');
	const field = new StreamVisibility();
	const window = sample(camera, 500);
	window.depth[0] = 0;
	const planet: [number, number, number] = [0, 0, 10000];
	ship.update(camera, window, false, 520);
	field.update(camera, window, false, 520);
	assert.equal(ship.skySphere(planet, 500), false);
	assert.equal(field.skySphere(planet, 500), true);
	// Same snapshot, wider atmosphere, or an eye inside the shell.
	assert.equal(ship.skySphere(planet, 8000), true);
	assert.equal(ship.skySphere([0, 0, 10], 500), true);
	const centre = sample(camera, 580);
	centre.depth[8 * 16 + 8] = 0;
	ship.update(camera, centre, false, 590);
	assert.equal(ship.skySphere(planet, 500), true);
	ship.update(camera, window, false, 620);
	assert.equal(ship.skySphere(planet, 500), false);
	camera.yaw += 1;
	ship.update(camera, window, false, 630);
	assert.equal(ship.skySphere(planet, 500), true);
});

it('lets the foreground settle before sky fetches and falls back when feedback is unavailable', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility();
	visibility.update(camera, null, false, 0);
	assert.equal(visibility.awaitingFeedback, true);
	assert.equal(visibility.skyVisible, false);
	const sky = sample(camera, 500);
	sky.depth[2] = 0;
	visibility.update(camera, sky, false, 510);
	assert.equal(visibility.skyVisible, false);
	assert.equal(visibility.awaitingFeedback, true);
	visibility.update(camera, sky, false, 700);
	assert.equal(visibility.skyVisible, true);
	assert.equal(visibility.awaitingFeedback, false);
	assert.equal(visibility.skyDisc(camera.forward(), 0.05), false);
	const opening = sample(camera, 720);
	opening.depth[8 * 16 + 8] = 0;
	visibility.update(camera, opening, false, 740);
	assert.equal(visibility.skyDisc(camera.forward(), 0.05), true);
	visibility.update(camera, undefined, false, 800);
	assert.equal(visibility.skyDisc(camera.forward(), 0.05), true);
	assert.equal(visibility.skyVisible, true);
	assert.equal(visibility.pending, false);
});

it('waits out a brief depth gap before fetching a skydome during a pan', () => {
	for (const scene of ['map01', 'map02']) {
		const camera = new Camera();
		const view = new StreamVisibility(scene);
		view.update(camera, null, false, 0, undefined, 1);
		const wall = sample(camera, 500);
		view.update(camera, wall, false, 510, undefined, 1);
		camera.yaw += 0.6;
		view.update(camera, wall, false, 710, undefined, 1);
		assert.equal(view.skyVisible, true);
		assert.equal(view.skyDiscPending, true);
		const sky = sample(camera, 730);
		sky.depth.fill(0);
		view.update(camera, sky, false, 740, undefined, 1);
		assert.equal(view.skyDiscPending, false);
		assert.equal(view.skyDisc(camera.forward(), 0.1), true);
		camera.yaw += 0.6;
		view.update(camera, null, false, 940, undefined, 1);
		assert.equal(view.skyDiscPending, true);
		camera.yaw += 0.6;
		view.update(camera, null, false, 1240, undefined, 1);
		assert.equal(view.flyby, true);
		assert.equal(view.skyDiscPending, false);
		view.update(camera, sample(camera, 1250), false, 1260, undefined, 1);
		camera.yaw += 0.6;
		view.update(camera, undefined, false, 1280, undefined, 1);
		assert.equal(view.skyDiscPending, false);
	}
});

it('delays flyby refinement on outdoor Wuling pans while keeping indoor reads responsive', () => {
	for (const scene of ['map02', 'indie_dg007']) {
		const camera = new Camera();
		const view = new StreamVisibility(scene);
		view.update(camera, null, true, 10, undefined, 1);
		camera.yaw += 0.6;
		view.update(camera, null, true, 35, undefined, 1);
		assert.equal(view.flyby, scene === 'map02');
		view.update(camera, null, false, 600, undefined, 1);
		assert.equal(view.flyby, scene === 'map02');
		view.update(camera, null, false, 800, undefined, 1);
		assert.equal(view.flyby, false);
	}
});

it('only postpones departing meshes, expires a bad prediction and ignores a camera cut', () => {
	const camera = new Camera();
	const v = new StreamVisibility('map02');
	const tick = (now: number, angle: number) => {
		camera.yaw = angle;
		v.update(camera, null, true, now, undefined, 1, 1);
	};
	tick(10, Math.PI * 2 - 0.08);
	tick(30, 0);
	assert.equal(v.departing(7, -25, 0, 80, 2), true);
	assert.equal(v.departing(7, 40, 0, 80, 2), false);
	assert.equal(v.departing(8, -5, 0, 12, 1), false);
	for (let ms = 50; ms <= 270; ms += 20) tick(ms, (ms - 30) * 0.004);
	assert.equal(v.departing(7, -25, 0, 80, 2), false);
	tick(290, -2);
	assert.equal(v.departing(9, -25, 0, 80, 2), false);
	tick(310, -2);
	assert.equal(v.departing(9, -25, 0, 80, 2), false);
});
it('keeps the skydome out of the first cabin transfer when no surface has arrived yet', () => {
	const camera = new Camera();
	const visibility = new StreamVisibility('base01_lv001', 1050);
	const gap = (time: number) => {
		const frame = sample(camera, time);
		frame.depth.fill(0);
		return frame;
	};
	const tick = (now: number, depth: DepthSample | null, textured: boolean) =>
		visibility.update(camera, depth, true, now, undefined, undefined, 1, textured);
	tick(0, null, false);
	tick(2300, null, false);
	assert.equal(visibility.pending, false);
	assert.equal(visibility.skyVisible, false);
	tick(2800, gap(2790), false);
	tick(3120, gap(3110), false);
	assert.equal(visibility.skyVisible, false);
	tick(5040, gap(5030), true);
	assert.equal(visibility.skyVisible, false);
	tick(5320, sample(camera, 5310), true);
	assert.equal(visibility.skyVisible, false);
	// A genuine window becomes eligible even if the detail queue is still full.
	tick(6700, gap(6690), true);
	tick(7000, gap(6990), true);
	assert.equal(visibility.skyVisible, true);
});
