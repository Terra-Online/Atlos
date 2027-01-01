/* oxlint-disable no-await-in-loop -- offline export reads each template and level once */
import {
	type InteractiveParam,
	type LevelInteractive,
} from '3d-data-builder/formats/endfield/level-interactives';
import {
	splineCurves,
	type BezierCurve,
	type LevelSpline,
} from '3d-data-builder/formats/endfield/level-splines';
import { type MemoryPackValue } from '3d-data-builder/formats/endfield/memory-pack';

import type { Facilities } from '../levels/facilities.ts';
import type { Source } from '../levels/source.ts';
import { componentOf, componentParams } from './interactives/component-params.ts';

type Vec3 = [number, number, number];
type Placement = { row: LevelInteractive; template: MemoryPackValue; source: string };
type Unsupported = { id: string; template: string; reason: string };
const RAFT = '_InteractiveBambooRaftComponentDataForMemoryPack';
const DOCK = '_InteractiveBambooRaftDockComponentDataForMemoryPack';
const CURVE = { suffix: '_CurveMoveComponentDataForMemoryPack', diffKey: 'Comp_CurveMove', type: 88 };
const DOCK_KEYS = { suffix: DOCK, diffKey: 'Comp_InteractiveBambooRaftDock', type: 120 };

const integer = (params: Map<string, InteractiveParam>, key: string) =>
	Number(BigInt.asIntN(32, params.get(key)?.values[0]?.bits ?? 0n));
const float = (params: Map<string, InteractiveParam>, key: string) => {
	const view = new DataView(new ArrayBuffer(4));
	view.setUint32(0, Number(BigInt.asUintN(32, params.get(key)?.values[0]?.bits ?? 0n)), true);
	return view.getFloat32(0, true);
};
const point = (value: readonly number[]): Vec3 => [value[0], value[1], value[2]];
const distance = (a: readonly number[], b: readonly number[]) =>
	Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const reversed = (curve: BezierCurve): BezierCurve => [
	point(curve[3]),
	point(curve[2]),
	point(curve[1]),
	point(curve[0]),
];

/** A dock placement is a shore interaction point, not the boat root or a proved
 * walking connector. This guard rejects distant or ambiguous catalogue matches;
 * it does not represent an activation radius or authorize boarding through air. */
const DOCK_NODE_NEIGHBOURHOOD = 32;

/** Export authored spline transfers without constructing water support. The
 * independent shore and ride positions remain available to later access checks. */
export const raftTransports = (
	placements: Placement[],
	splines: ReadonlyMap<number, LevelSpline>,
	level: string,
) => {
	const unsupported: Unsupported[] = [];
	const transports: {
		id: string;
		kind: 'raft';
		level: string;
		template: string;
		source: string;
		position: Vec3;
		splineId: number;
		closed: boolean;
		curves: BezierCurve[];
		nodes: Vec3[];
		movement: {
			speed: number;
			tween: number;
			rampDistance: number | null;
			followsTangent: boolean;
			reverse: boolean;
			speedCurve: string | null;
		};
		docks: { id: string; nodeIndex: number; position: Vec3; ridePosition: Vec3; separation: number }[];
		legs: { from: string; to: string; direction: 'forward' | 'reverse'; curves: BezierCurve[] }[];
		snapshot: 'completed-game';
		unpricedCosts: string[];
	}[] = [];
	const fail = (row: LevelInteractive, reason: string) =>
		unsupported.push({ id: String(row.id), template: row.template, reason });
	for (const { row, template, source } of placements) {
		if (!componentOf(template, RAFT)) continue;
		try {
			const params = componentParams(template, row, CURVE);
			if (!params) throw new Error('raft curve component unavailable');
			const splineId = integer(params, 'spline_id');
			const spline = splines.get(splineId);
			if (!spline || spline.knots.length < 2) throw new Error(`raft spline ${splineId} unavailable`);
			const curves = splineCurves(spline, spline.closed);
			const nodes = curves.map((curve) => point(curve[0]));
			if (!spline.closed) nodes.push(point(curves.at(-1)![3]));
			if (curves.flat(2).some((value) => !Number.isFinite(value))) throw new Error('nonfinite raft spline');
			const speed = float(params, 'speed');
			if (!Number.isFinite(speed) || speed <= 0) throw new Error('raft speed must be finite and positive');
			const tween = integer(params, 'tween');
			const rampDistance = tween === 1 ? float(params, 'distance') : null;
			if (rampDistance !== null && (!Number.isFinite(rampDistance) || rampDistance < 0))
				throw new Error('invalid raft ramp distance');
			transports.push({
				id: String(row.id),
				kind: 'raft',
				level,
				template: row.template,
				source,
				position: point(row.position),
				splineId,
				closed: spline.closed,
				curves,
				nodes,
				movement: {
					speed,
					tween,
					rampDistance,
					followsTangent: integer(params, 'curve_move_direction') === 1,
					reverse: integer(params, 'curve_is_reverse') !== 0,
					speedCurve:
						integer(params, 'use_curve_control_speed') !== 0
							? (params.get('speed_variation_curve_key')?.values[0]?.text ?? '')
							: null,
				},
				docks: [],
				legs: [],
				snapshot: 'completed-game',
				unpricedCosts: ['call', 'wait', 'board', 'alight'],
			});
		} catch (error) {
			fail(row, error instanceof Error ? error.message : String(error));
		}
	}
	for (const { row, template } of placements) {
		if (!componentOf(template, DOCK)) continue;
		const params = componentParams(template, row, DOCK_KEYS);
		if (!params) {
			fail(row, 'dock component unavailable');
			continue;
		}
		const nodeIndex = integer(params, 'node_index');
		const matches = transports.filter(
			(raft) =>
				nodeIndex >= 0 &&
				nodeIndex < raft.nodes.length &&
				distance(raft.nodes[nodeIndex], row.position) <= DOCK_NODE_NEIGHBOURHOOD,
		);
		if (matches.length !== 1) {
			fail(
				row,
				matches.length ? 'dock matches several raft spline nodes' : 'dock has no nearby authored spline node',
			);
			continue;
		}
		const raft = matches[0],
			ridePosition = raft.nodes[nodeIndex];
		if (raft.docks.some((dock) => dock.nodeIndex === nodeIndex)) {
			fail(row, 'several docks name the same raft node');
			continue;
		}
		raft.docks.push({
			id: String(row.id),
			nodeIndex,
			position: point(row.position),
			ridePosition,
			separation: distance(ridePosition, row.position),
		});
	}
	for (const raft of transports) {
		raft.docks.sort((a, b) => a.nodeIndex - b.nodeIndex);
		for (const from of raft.docks)
			for (const to of raft.docks) {
				if (from === to) continue;
				const low = Math.min(from.nodeIndex, to.nodeIndex),
					high = Math.max(from.nodeIndex, to.nodeIndex);
				const forward = from.nodeIndex < to.nodeIndex;
				const curves = raft.curves.slice(low, high);
				raft.legs.push({
					from: from.id,
					to: to.id,
					direction: forward ? 'forward' : 'reverse',
					curves: forward ? curves : curves.toReversed().map(reversed),
				});
			}
		if (raft.docks.length < 2)
			unsupported.push({
				id: raft.id,
				template: raft.template,
				reason: 'raft has fewer than two unambiguous docks',
			});
	}
	return { transports, unsupported };
};

/** Read both template defaults and placement overrides from the installation. */
export const collectRaftTransports = async (input: Source, levels: Facilities['levels']) => {
	const table = await input.templates();
	const transports: ReturnType<typeof raftTransports>['transports'] = [];
	const unsupported: Unsupported[] = [];
	for (const level of levels) {
		const { splines } = level;
		const placements: Placement[] = [],
			seen = new Set<string>();
		for (const { row, source } of level.rows) {
			if (!row.template.includes('raft')) continue;
			if (seen.has(String(row.id))) continue;
			seen.add(String(row.id));
			const templatePath = table.path(row.template);
			if (!templatePath) {
				unsupported.push({ id: String(row.id), template: row.template, reason: 'raft template unavailable' });
				continue;
			}
			const template = await table.load(templatePath);
			placements.push({ row, template, source });
		}
		const result = raftTransports(placements, splines, level.id);
		transports.push(...result.transports);
		unsupported.push(...result.unsupported);
	}
	return { transports, unsupported };
};
