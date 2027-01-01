import {
	conditionResults,
	groupsShown,
	resolveSceneValues,
} from '@endfield/noclip-format/conditions';
import type { PointView } from '@endfield/noclip-format/oem';
import type { StatesInfo } from '@endfield/noclip-format/states';
import type { Vec3 } from '@endfield/noclip-format/values';

import type { DecodePool } from '../package/decode-pool.ts';
import type { ViewerPackage } from '../package/viewer-package.ts';

import type { CameraPose } from './noclip-controls.ts';
import {
	type PointDraw,
	type PointScratch,
	type Triangle,
	pointBlocked,
	pointEnclosure,
	pointFrameFits,
	pointPose,
	pointTriangles,
} from './point-view.ts';

/**
 * @param ground terrain sampler shared with ordinary point framing
 * @param scratch optional exclusive storage. Callbacks must consume the supplied triangles synchronously.
 * @returns a view and optional authored obstruction states; unrelated controls are never switched
 */
export const pointPreview = async (
	pkg: ViewerPackage,
	pool: Pick<DecodePool, 'run'>,
	target: Vec3,
	states: StatesInfo,
	levelIndex: number | null,
	picks: ReadonlyMap<number, number>,
	ground: (x: number, z: number) => number | null,
	signal: AbortSignal,
	framing?: {
		headings: readonly number[];
		score: (pose: CameraPose, triangles: readonly Triangle[]) => number;
	},
	focus?: (pose: CameraPose, triangles: readonly Triangle[], targets: readonly PointDraw[]) => number[],
	scratch?: PointScratch,
): Promise<Omit<PointView, 'key'>> => {
	const visibility = (values: ReadonlyMap<number, number>) =>
		groupsShown(states, conditionResults(states, resolveSceneValues(states, values)));
	const original = visibility(picks);
	const targets: PointDraw[] = [];
	let triangles = await pointTriangles(pkg, pool, target, original, signal, {
		radius: framing ? 26 : 16,
		scratch,
		sources: !!focus,
		onTarget: focus && ((draw) => targets.push(draw)),
	});
	const visible = (shown: readonly boolean[]) =>
		triangles.filter((triangle) => triangle.group !== undefined && shown[triangle.group]);
	// The first read already selected exactly the original visible groups.
	let initialTriangles = triangles;
	const finish = (pose: Omit<PointView, 'key'>): Omit<PointView, 'key'> =>
		focus ? { ...pose, focus: focus(pose, initialTriangles, targets) } : pose;
	const directed = framing?.headings.length
		? pointPose(target, initialTriangles, ground, {
				context: false,
				headings: framing.headings,
				score: (pose) => framing.score(pose, initialTriangles),
			})
		: null;
	const initial = directed?.clear
		? directed
		: pointPose(target, initialTriangles, ground, { context: false });
	// Only controls attached to nearby visible geometry can obstruct this approach.
	// A clear interior view does not rule out a more useful entrance view.
	const localControls = new Set(
		[...new Set(initialTriangles.map((triangle) => triangle.group))].flatMap((group) => {
			if (group === undefined) {
				return [];
			}
			const condition = states.groups[group].condition;
			return condition === null
				? []
				: states.conditionalSets[condition].alternatives.flatMap((requirements) =>
						requirements.map((r) => r.control),
					);
		}),
	);
	const values = resolveSceneValues(states, picks);
	const candidates = states.controls.flatMap((control, index) => {
		if (
			!localControls.has(index) ||
			control.source.kind !== 'user' ||
			(levelIndex !== null && !control.levels.includes(levelIndex))
		) {
			return [];
		}
		const door = control.kind === 'door' || control.kind === 'destruction';
		const hide =
			control.kind === 'script' &&
			control.drivers.some(
				(driver) =>
					driver.value === 0 &&
					(driver.kind === 'switch' || (driver.kind === 'event' && driver.event === 'combat')),
			);
		if (!door && !hide) {
			return [];
		}
		const before = door ? 0 : 1,
			after = door ? 1 : 0;
		if (values[index] !== before || !control.values.some((value) => value.value === after)) {
			return [];
		}
		const shown = visibility(new Map([...picks, [index, after]]));
		const removed = new Set(
			original.flatMap((wasShown, group) => (wasShown && !shown[group] ? [group] : [])),
		);
		return removed.size === 0
			? []
			: [{ control: control.id, label: control.name, before, after, shown, removed }];
	});
	if (candidates.length === 0 && initial.clear) {
		return finish(initial);
	}
	// Initial clear views sit 10 m from the target. Their six-metre enclosure
	// probes are already covered by the initial geometry read; zero cannot improve.
	const enclosure =
		initial.clear && initial.position.every((v, axis) => Math.abs(v - target[axis]) + 6 <= 16)
			? pointEnclosure(initial.position, initialTriangles)
			: null;
	if (enclosure === 0) {
		return finish(initial);
	}
	const union = original.map(
		(shown, group) => shown || candidates.some((candidate) => candidate.shown[group]),
	);
	triangles = await pointTriangles(pkg, pool, target, union, signal, { radius: 26, sources: !!focus, scratch });
	initialTriangles = visible(original);
	const initialEnclosure =
		enclosure ?? (initial.clear ? pointEnclosure(initial.position, initialTriangles) : Infinity);
	for (const candidate of candidates) {
		const obstruction = initialTriangles.filter(
			(triangle) => triangle.group !== undefined && candidate.removed.has(triangle.group),
		);
		if (obstruction.length === 0) {
			continue;
		}
		const min: Vec3 = [Infinity, Infinity, Infinity],
			max: Vec3 = [-Infinity, -Infinity, -Infinity];
		for (const triangle of obstruction) {
			for (const vertex of triangle) {
				for (let axis = 0; axis < 3; axis++) {
					min[axis] = Math.min(min[axis], vertex[axis]);
					max[axis] = Math.max(max[axis], vertex[axis]);
				}
			}
		}

		const after = pointPose(target, visible(candidate.shown), ground, {
			context: false,
			distances: [10, 16, 22],
			accept: (pose) => pointFrameFits(pose, min, max) && pointBlocked(pose.position, target, obstruction),
		});
		// Require both an actual blocked ray before and a clear inspection bundle after.
		// Nearby doors or script groups alone are not evidence of an interaction link.
		if (
			after.clear &&
			(!initial.clear || pointEnclosure(after.position, initialTriangles) < initialEnclosure)
		) {
			return finish({
				...after,
				interactions: [
					{
						control: candidate.control,
						label: candidate.label,
						before: candidate.before,
						after: candidate.after,
					},
				],
			});
		}
	}
	if (initial.clear) return finish(initial);
	// The offline preview pass has the wider triangle set and time to search
	// between the normal bearings. Keep the same lens and clearance tests.
	if (focus) {
		const alternate = pointPose(target, initialTriangles, ground, {
			context: false,
			headings: Array.from({ length: 64 }, (_, index) => index * Math.PI / 32),
			distances: [10, 12, 15],
		});
		if (alternate.clear) return finish(alternate);
	}
	return finish(pointPose(target, initialTriangles, ground));
};
