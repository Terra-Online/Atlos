import { levelInteractiveFromValue } from '3d-data-builder/formats/endfield/level-interactives';
import { type LevelSpline, splineCurves } from '3d-data-builder/formats/endfield/level-splines';
import type { MemoryPackValue } from '3d-data-builder/formats/endfield/memory-pack';

import { componentOf, componentParams } from './interactives/component-params.ts';
import { atomFloat } from './interactives/template-data.ts';

const COIN = {
	suffix: '_InteractiveCollectionCoinComponentDataForMemoryPack',
	diffKey: 'Comp_InteractiveCollectionCoin',
	type: 142,
};
const START_AREA = {
	suffix: '_InteractiveStartAreaComponentDataForMemoryPack',
	diffKey: 'Comp_InteractiveLogicStartArea',
	type: 36,
};
type Source = { buildGuid: string; contentHash: string; path: string };

/** Retain the effective source motion separately from the placed interaction volume.
 * Runtime logic starts at the authored first knot even when the placed actor
 * begins elsewhere. A route still needs its own activation and time witness.
 */
export const coinMotion = (
	template: MemoryPackValue,
	placement: MemoryPackValue,
	id: string,
	loadSplines: () => LevelSpline[],
	source: Source,
) => {
	if (!componentOf(template, COIN.suffix)) return null;
	const row = levelInteractiveFromValue(placement, BigInt(id));
	const values = componentParams(template, row, COIN)!;
	const atoms = (key: string) => values.get(key)?.values.map((value) => value.bits) ?? [];
	const int = (key: string) => Number(BigInt.asIntN(32, atoms(key)[0] ?? 0n));
	const floats = (key: string) => atoms(key).map(atomFloat);
	if (int('movable') !== 1) return null;
	const splineId = int('spline_id');
	const matches = loadSplines().filter((spline) => spline.id === splineId);
	if (!Number.isInteger(splineId) || splineId <= 0 || matches.length !== 1 || matches[0].knots.length < 2)
		throw new Error('moving coin spline is missing or ambiguous in the placement source');
	const spline = matches[0];
	const curves = splineCurves(spline, spline.closed);
	const repeatFrom = spline.closed ? 0 : int('partly_loop') === 1 ? int('partly_loop_index') : null;
	if (repeatFrom !== null && (repeatFrom < 0 || repeatFrom >= curves.length))
		throw new Error('moving coin loop begins outside its authored curves');
	const speed = floats('speed')[0];
	const radius = floats('radius')[0];
	const speeds = floats('speed_list');
	const nearby = atoms('wait_for_nearby_list');
	const waits = floats('wait_time_list');
	const smooth = atoms('use_smooth_speed_list');
	const useSameSpeed = int('use_same_speed') === 1;
	if (
		!Number.isFinite(speed) || speed <= 0 ||
		!Number.isFinite(radius) || radius < 0 ||
		speeds.some((value) => !Number.isFinite(value) || value <= 0) ||
		waits.some((value) => !Number.isFinite(value) || value < 0) ||
		[nearby, waits, smooth].some((list) => list.length !== 0 && list.length !== curves.length) ||
		(!useSameSpeed && speeds.length !== curves.length)
	) throw new Error('invalid moving coin speed or per-segment gates');
	// The inactive start area raises its enter event on the loaded
	// entity's first tick without applying a spatial check.
	const spatial = componentParams(template, row, START_AREA);
	const automatic = spatial?.get('active')?.values[0]?.bits === 0n;
	return {
		activation: automatic ? 'loaded-entity-tick' : 'unresolved',
		model: 'source-coin-spline-v1' as const,
		source,
		splineId,
		closed: spline.closed,
		repeatFrom,
		placedPosition: row.position,
		startPosition: curves[0][0],
		nearbyWaitRadius: radius,
		camouflaged: int('camouflage') === 1,
		timeLimited: int('time_limited') === 1,
		countdownDuration: floats('countdown_duration')[0] ?? null,
		segments: curves.map((curve, index) => ({
			curve,
			speed: useSameSpeed ? speed : speeds[index],
			requiresNearby: (nearby[index] ?? 0n) !== 0n,
			waitSeconds: waits[index] ?? 0,
			smoothSpeed: (smooth[index] ?? 0n) !== 0n,
		})),
	};
};
