import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Box3, BufferGeometry, OrthographicCamera, Vector3 } from 'three';
import { cameraDirection, createFloorGeometry, createLayerFrame, defaultCameraDirection, getFloorFitPoints,
    heightScale, projectLayerPoint, refineFloorFitBounds, resolveCameraFrame, worldZDirection } from '../src/scene/region/floorMesh.ts';
import type { LayerView } from '../../../src/store/viewState.ts';
import { projectPortalArrow } from '../src/components/portal/portalArrow.ts';

test('camera directions are scoped to the named outdoor levels', () => {
    assert.deepEqual(defaultCameraDirection('map01_lv003'), new Vector3(.0241, .5, 1).normalize());
    assert.deepEqual(defaultCameraDirection('map02_lv002'), new Vector3(.8814, .6245, 1).normalize());
    assert.deepEqual(defaultCameraDirection('map02_lv010'), new Vector3(-.3829, .7359, 1).normalize());
    assert.deepEqual(defaultCameraDirection('map02_lv004'), cameraDirection);
    assert.deepEqual(defaultCameraDirection('indie_dg005'), cameraDirection);
    assert.deepEqual(defaultCameraDirection('indie_dg007'), cameraDirection);
    assert.deepEqual(defaultCameraDirection('map02_lv011'), cameraDirection);
    assert.deepEqual(defaultCameraDirection(), cameraDirection);
});

test('compresses only the first tower gap and round-trips game coordinates beyond the ruler', () => {
    const bounds = new Box3(new Vector3(-101, -4, -282), new Vector3(207, 2200, 79));
    const frame = createLayerFrame(bounds, 'indie_dg007');
    const heights = [-2000, 0, 299, 300, 301, 1220, 2139, 2140, 2141, 2200, 5000];
    let renderedY = -Infinity;
    for (const y of heights) {
        const world = frame.world([450, y, -750]);
        assert.equal(world.x, 397);
        assert.equal(world.z, 648.5);
        assert(world.y > renderedY);
        renderedY = world.y;
        const [x, actualY, z] = frame.game(world);
        assert.equal(x, 450);
        assert.equal(z, -750);
        assert(Math.abs(actualY - y) < 1e-9);
    }
    assert(Math.abs(frame.worldY(2140) - frame.worldY(300) - 160) < 1e-9);
    assert(Math.abs(frame.worldY(2200) - frame.worldY(2140) - 96) < 1e-9);
    assert.equal(frame.worldY(-4), -frame.worldY(2200));
    for (const level of ['map02_lv004', 'indie_dg016']) {
        const ordinary = createLayerFrame(bounds, level);
        const point = [450, 1220, -750] as const;
        assert.deepEqual(ordinary.world([...point]), projectLayerPoint([...point], bounds.getCenter(new Vector3())));
        assert.deepEqual(ordinary.game(ordinary.world([...point])), [...point]);
    }
});

test('distinguishes a legacy tower orbit from compressed and ambiguous saves using the terrain span', () => {
    const bounds = new Box3(new Vector3(-101, -4, -282), new Vector3(207, 2200, 79));
    const region = { level: 'indie_dg007', batches: [{
        id: 0, positions: new Float32Array([...bounds.min, ...bounds.max]), indices: new Uint16Array(),
    }] };
    const display = createLayerFrame(bounds, region.level);
    const { min, max } = bounds;
    const span = display.worldY(max.y) - display.worldY(min.y);
    const direction = new Vector3(.6, .3, -.74).normalize();
    const target = new Vector3(115, 1060, -30);
    const legacyEye = target.clone().multiply(new Vector3(1, heightScale, 1))
        .addScaledVector(direction, (max.y - min.y) * heightScale * 2).divide(new Vector3(1, heightScale, 1)).toArray();
    const manualTarget = display.world([160, 2150, -90]).add(new Vector3(35, 10, -37));
    const manualEye = manualTarget.clone().addScaledVector(direction, span * 2.4);
    const legacy: LayerView = { eye: legacyEye, target: target.toArray(), height: 900, floor: 4 };
    const manual: LayerView = { eye: display.game(manualEye), target: display.game(manualTarget), height: 180, floor: 3 };
    assert.deepEqual(resolveCameraFrame(region, legacy), { ...legacy, cameraFrameVersion: 0 });
    assert.deepEqual(resolveCameraFrame(region, manual), { ...manual, cameraFrameVersion: 1 });
    const ambiguous = { ...legacy, overview: manual };
    assert.deepEqual(resolveCameraFrame(region, ambiguous), { ...ambiguous, cameraFrameVersion: 1 });
    const tagged = { ...legacy, cameraFrameVersion: 1 };
    assert.equal(resolveCameraFrame(region, tagged), tagged);
    assert.equal(resolveCameraFrame({ ...region, level: 'indie_dg016' }, legacy), legacy);
});

test('keeps east to the right and north up while preserving upward mesh normals', () => {
    const geometry = createFloorGeometry({
        id: 0,
        positions: new Float32Array([0, 0, 0, 0, 0, 4, 4, 0, 0]),
        indices: new Uint32Array([0, 1, 2]),
    }, new Vector3(), [0, 20]);
    const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 1000);
    camera.position.set(0, 100, 0.1);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();

    const position = geometry.getAttribute('position');
    const projected = (index: number) => new Vector3().fromBufferAttribute(position, index).project(camera);
    const zero = projected(0);
    assert(projected(1).y > zero.y);
    assert(projected(2).x > zero.x);
    assert(Math.abs(projected(1).x - zero.x) < 1e-8);
    assert.equal(position.getZ(1), 4 * worldZDirection);
    assert(geometry.getAttribute('normal').getY(1) > 0.99);
    geometry.dispose();
});

test('gives exposed deck edges depth without drawing a wall along the internal diagonal', () => {
    const geometry = createFloorGeometry({
        id: 1,
        positions: new Float32Array([0, 0, 0, 0, 0, 4, 4, 0, 4, 4, 0, 0]),
        indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    }, new Vector3(), [0, 20]);
    const positions = geometry.getAttribute('position');
    const colors = geometry.getAttribute('color');
    const normals = geometry.getAttribute('normal');
    const center = new Vector3(2, 0, -2);
    const outside = new Vector3();
    assert.equal(positions.count, 4 + 4 * 4);
    assert.equal(geometry.index?.count, 6 + 4 * 6);
    for (let edge = 4; edge < positions.count; edge += 4) {
        assert.equal(positions.getY(edge), 0);
        assert(positions.getY(edge + 2) < 0);
        assert(colors.getX(edge + 2) < colors.getX(edge));
        outside.fromBufferAttribute(positions, edge).sub(center);
        assert(new Vector3().fromBufferAttribute(normals, edge).dot(outside) > 0);
    }
    geometry.dispose();
});

test('keeps ordered exposed rims and byte-exact normals for degenerate and non-manifold faces', () => {
    const geometry = createFloorGeometry({
        id: 1,
        positions: new Float32Array([0, -0, 0, 1, 0, 0, 0, 0, 2, 0, 0, -2, 0.5, 0, 0, 3, 0, -0, 1, 0, -0]),
        indices: new Uint32Array([0, 1, 2, 1, 0, 3, 0, 1, 4, 0, 0, 0, 0, 5, 6, 2, 5, 2]),
    }, new Vector3(), [0, 20]);
    const points = geometry.getAttribute('position');
    const expected = [[1, 2], [2, 0], [0, 3], [3, 1], [0, 5], [5, 6], [6, 0]].flat();
    assert.equal(points.count, 7 + 2 * expected.length);
    for (let i = 0; i < expected.length; i++) {
        const top = 7 + Math.floor(i / 2) * 4 + i % 2;
        const original = new Vector3().fromBufferAttribute(points, expected[i]);
        assert.deepEqual(new Vector3().fromBufferAttribute(points, top), original);
    }
    const reference = new BufferGeometry().setAttribute('position', points).setIndex(geometry.index);
    reference.computeVertexNormals();
    const bytes = (g: BufferGeometry) => Buffer.from(g.getAttribute('normal').array.buffer);
    assert.deepEqual(bytes(geometry), bytes(reference));
    geometry.dispose();
    reference.dispose();
});

test('fits the complete terrain and rims from default and orbited camera angles', () => {
    const positions: number[] = [], indices: number[] = [];
    for (let i = 0; i < 40; i++) {
        const x = i - 20, y = Math.sin(i) * 4, z = Math.cos(i) * 8;
        positions.push(x, y, z, x, y + 1, z + 3, x + 3, y, z);
        indices.push(i * 3, i * 3 + 1, i * 3 + 2);
    }
    const batch = { id: 1, positions: new Float32Array(positions), indices: new Uint32Array(indices) };
    const camera = new OrthographicCamera();
    let neededRefinement = false;
    for (const origin of [new Vector3(), new Vector3(62, 3, -72)]) {
        const geometry = createFloorGeometry(batch, origin, [-4, 5]);
        const points = getFloorFitPoints(geometry);
        assert(points && points.length <= 32);
        const positions = geometry.getAttribute('position');
        const point = new Vector3();
        for (const direction of [cameraDirection, new Vector3(-3, 1, 2), new Vector3(4, 0.5, -3)]) {
            camera.position.copy(direction).multiplyScalar(100);
            camera.lookAt(0, 0, 0);
            camera.updateMatrixWorld();
            const inverse = camera.matrixWorldInverse;
            const cached = new Box3().setFromPoints(points.map((vertex) => vertex.clone().applyMatrix4(inverse)));
            const full = new Box3();
            for (let i = 0; i < positions.count; i++) {
                full.expandByPoint(point.fromBufferAttribute(positions, i).applyMatrix4(inverse));
            }
            if (direction !== cameraDirection) {
                neededRefinement ||= cached.min.distanceTo(full.min) > 1e-6 || cached.max.distanceTo(full.max) > 1e-6;
                refineFloorFitBounds(geometry, cached, inverse);
            }
            assert(cached.min.distanceTo(full.min) < 1e-6);
            assert(cached.max.distanceTo(full.max) < 1e-6);
        }
        geometry.dispose();
    }
    assert(neededRefinement);
});

test('projects both portal arrow axes and reverses the heading when orbiting around the portal', () => {
    const camera = new OrthographicCamera(-180, 180, 90, -90, 0.1, 1000);
    const bearing: [number, number] = [-0.8, 0.6];
    const assertProjection = () => {
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld();
        const origin = new Vector3().project(camera);
        const screenVector = (x: number, z: number) => {
            const end = new Vector3(x, 0, z * worldZDirection).project(camera).sub(origin);
            return [end.x * 180, -end.y * 90];
        };
        const { matrix } = projectPortalArrow(bearing, camera.matrixWorldInverse);
        const expected = [...screenVector(0.6, 0.8), ...screenVector(0.8, -0.6)];
        expected.forEach((value, i) => assert(Math.abs(value - matrix[i]) < 1e-9));
        return matrix;
    };

    camera.position.set(30, 25, 60);
    const first = assertProjection();
    assert(first[0] ** 2 + first[1] ** 2 < 1);
    camera.position.set(-30, 25, -60);
    const opposite = assertProjection();
    assert(first[0] * opposite[0] + first[1] * opposite[1] < 0);
});

test('a north-up portal points east at zero degrees and south at minus ninety', () => {
    const camera = new OrthographicCamera(-90, 90, 90, -90, 0.1, 1000);
    camera.position.set(0, 100, 0);
    camera.up.set(0, 0, -1);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();

    const assertFacing = (bearing: [number, number], x: number, y: number) => {
        const { matrix } = projectPortalArrow(bearing, camera.matrixWorldInverse);
        assert(Math.abs(matrix[0] - x) < 1e-9);
        assert(Math.abs(matrix[1] - y) < 1e-9);
    };
    assertFacing([0, 1], 1, 0);
    assertFacing([1, 0], 0, 1);
    assertFacing([-1, 0], 0, -1);
    assertFacing([Math.sqrt(3) / 2, 0.5], 0.5, Math.sqrt(3) / 2);
});
