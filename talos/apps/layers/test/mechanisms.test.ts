import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectMechanisms, platformKind, presentRockModels } from '../scripts/region/mechanisms.mjs';
const rockModels = {
    source: { buildGuid: 'test-build' },
    models: {
        board: {
            vertices: [0, 0, 0, 1, 0, 0, 1, 0.5, 1, 0, 0.5, 1],
            normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
            indices: [0, 1, 2, 0, 2, 3],
        },
    },
};

const level = 'map02_lv011';
const templates = ['int_movingPlat_client_only', 'int_platform_automove_wltech', 'int_platform_waypoint_wltech'];
const origin = { x: 10, y: 20, z: 30 };
const zero = { x: 0, y: 0, z: 0 };
const scale = { x: 1, y: 2, z: 1.5 };
const rotation = { x: 0, y: 90, z: 0 };
const knots = [[0, 0, 0], [8, 0, 0], [8, 4, 6]];
const start = [10, 20, 30];
const second = [18, 20, 30];
const end = [18, 24, 36];

function file(template: string, path = knots, parameters: Record<string, number> = {}) {
    const properties = Object.entries({ spline_id: 12, ...parameters }).map(([key, valueBit64]) =>
        ({ key, value: { valueArray: [{ valueBit64 }] } }));
    return {
        interactives: [{ levelLogicId: 1, entityDataIdKey: template, position: origin, scale, rotation,
            componentProperties: { 89: properties } }],
        splines: [{ splineId: 12, position: origin, rotation: zero, closed: true, knots: path.map((Position) => ({
            Position, TangentIn: zero, TangentOut: zero, Rotation: { value: { ...zero, w: 1 } },
        })) }],
    };
}

const vertices = [10, 20, 30, 12, 20, 30, 12, 20, 32, 10, 20, 32];
const indices = [0, 1, 2, 0, 2, 3];
const relativeVertices = [0, 0, 0, 2, 0, 0, 2, 0, 2, 0, 0, 2];
const staticSupport = { id: '1', level, positions: vertices, indices };
const movingSupport = {
    id: '1', level, surfaces: [
        { vertices: [[10, 30, 30], [12, 30, 30], [12, 30, 32]] },
        { vertices: [[10, 20, 30], [12, 20, 30], [12, 20, 32], [10, 20, 32]] },
    ],
    surfacePoses: [[{ fromPose: 1, toPose: 1 }], [{ fromPose: 0, toPose: 0 }]],
};

const floorAt = ([, y]: number[]) => y < 22 ? 1 : 2;

test('exports only the three Wuling board templates with a shared body or the available support geometry', () => {
    for (const template of ['int_platform_automove_floatingtower', 'int_platform_automove_machine01',
        'int_platform_automove_airwall', 'int_platform_stone_automove_airwall']) {
        assert.equal(platformKind(template), null);
    }
    for (const [index, template] of templates.entries()) {
        assert.equal(platformKind(template), 'board');
        const traversal = {
            source: rockModels.source,
            staticSupports: index < 2 ? [staticSupport] : [],
            movingSupports: index === 2 ? [movingSupport] : [],
        };
        const files = [file(template)];
        const mechanism = collectMechanisms(level, traversal, files, floorAt, rockModels);
        assert.equal(mechanism.length, 1);
        assert.equal(mechanism[0].kind, 'board');
        assert.deepEqual(mechanism[0].body, { model: 'board', scale: [1, 2, 1.5], rotation: [0, 90, 0] });
        assert.equal(mechanism[0].vertices, undefined);
        assert.deepEqual(mechanism[0].floors, [1, 2]);
        assert.deepEqual(presentRockModels(mechanism, rockModels), { board: rockModels.models.board });

        const [fallback] = collectMechanisms(level, { ...traversal, source: { buildGuid: 'different' } }, files, floorAt, rockModels);
        assert.equal(fallback.kind, 'board');
        assert.equal(fallback.body, undefined);
        assert.deepEqual(fallback.vertices, relativeVertices);
        assert.deepEqual(fallback.indices, indices);
    }
});

test('closed splines add a closing leg only for an implicit multi-knot loop', () => {
    const traversal = { source: rockModels.source, staticSupports: [], movingSupports: [] };
    for (const { points, parameters, mode, waypoints } of [
        { points: knots, mode: 'loop', waypoints: [start, second, end, start] },
        { points: knots.slice(0, 2), mode: 'return', waypoints: [start, second] },
        { points: knots, parameters: { curve_target_index: 2 }, mode: 'return', waypoints: [start, second, end] },
        { points: knots, parameters: { curve_start_index: 1, curve_target_index: 0 }, mode: 'return', waypoints: [second, start] },
    ]) {
        const [track] = collectMechanisms(level, traversal, [file(templates[0], points, parameters)], floorAt, rockModels);
        assert.equal(track.mode, mode);
        assert.deepEqual(track.path.filter((point: number[]) =>
            [start, second, end].some((knot) => knot.every((value, i) => value === point[i]))), waypoints);
    }
});
