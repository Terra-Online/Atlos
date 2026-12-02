import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    Box3, Color, DoubleSide, FrontSide, GreaterDepth, Group, LessEqualDepth, Mesh, MeshBasicMaterial, MeshStandardMaterial,
    PlaneGeometry, Vector3,
} from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { createTrackerCursor as createCursor } from '../src/scene/tracker/trackerCursor.ts';
import { createFloorQueries } from '../src/scene/region/terrainOcclusion.ts';
import { createLayerFrame } from '../src/scene/region/floorMesh.ts';
import styles from '../src/styles/tokens.module.scss';

function createTrackerCursor(meshes: Mesh[], scale: number, dark: boolean, gameY?: (y: number) => number) {
    const floors = createFloorQueries(meshes);
    const cursor = createCursor(floors, scale, dark, gameY);
    return { ...cursor, update(frame: Parameters<typeof cursor.update>[0]) {
        floors.sync();
        return cursor.update(frame);
    } };
}

const heightScale = 1.6;
const fromAbove = new Vector3(0, -1, 0);
const floor = (y: number, width = 40) => {
    const plane = new Mesh(new PlaneGeometry(width, width).rotateX(-Math.PI / 2),
        new MeshBasicMaterial({ side: DoubleSide }));
    plane.position.y = y;
    return plane;
};
const update = (rig: ReturnType<typeof createTrackerCursor>,
    position: Vector3 | undefined, time = 0, options: {
        heading?: number; pitch?: number; pixelsPerUnit?: number; moving?: boolean; reducedMotion?: boolean;
    } = {}) => rig.update({
    time, position, heading: 0, pitch: 0, pixelsPerUnit: 8, moving: false, reducedMotion: false, ...options,
});
const bodyOf = (rig: ReturnType<typeof createTrackerCursor>) => rig.group.children[0] as Group;
const groundOf = (rig: ReturnType<typeof createTrackerCursor>) => rig.group.children[1] as Group;

test('extruded 2D icon geometry, 3D yaw/pitch attitude, theme, occlusion pass, and uniform zoom scale', (t) => {
    const rig = createTrackerCursor([], heightScale, false);
    t.after(rig.dispose);
    const body = bodyOf(rig);
    const icon = body.children[0] as Mesh<PlaneGeometry, MeshStandardMaterial[]>;
    const peek = body.children[1] as Mesh<PlaneGeometry, MeshBasicMaterial>;
    assert.equal(icon.geometry.index, null);
    assert.equal(icon.geometry.groups.length, 2);
    const box = icon.geometry.boundingBox!;
    const size = box.getSize(new Vector3());
    assert(Math.abs(box.min.y - 0.04) <= 1e-6);
    assert(size.distanceTo(new Vector3(0.81, 0.09, 1)) <= 1e-6);
    const positions = icon.geometry.getAttribute('position');
    const normals = icon.geometry.getAttribute('normal');
    const facets = new Set<string>();
    const normal = new Vector3();
    const corner = new Vector3();
    let topCaps = 0, bottomCaps = 0, beveled = 0, horizontalWalls = 0;
    for (let i = 0; i < positions.count; i += 3) {
        normal.fromBufferAttribute(normals, i);
        assert(Math.abs(normal.length() - 1) < 1e-6);
        assert(normal.distanceTo(corner.fromBufferAttribute(normals, i + 1)) < 1e-6);
        assert(normal.distanceTo(corner.fromBufferAttribute(normals, i + 2)) < 1e-6);
        if (normal.y > 0.99) topCaps++;
        else if (normal.y < -0.99) bottomCaps++;
        else if (Math.abs(normal.y) <= 1e-6) horizontalWalls++;
        else beveled++;
        facets.add(normal.toArray().map((v) => (Math.abs(v) < 1e-6 ? 0 : v).toFixed(4)).join(','));
    }
    assert.equal(facets.size, 14);
    assert(topCaps === 10 && bottomCaps === 10 && beveled === 16 && horizontalWalls === 8);
    assert(icon.material[0].emissiveIntensity > 0);
    const colorsBefore = icon.material.map((material) => material.color.getHex());
    rig.setTheme(true);
    assert(icon.material.every((material, i) => material.color.getHex() !== colorsBefore[i]));
    assert(icon.material[1].emissiveIntensity > 0);

    assert.equal(peek.geometry, icon.geometry);
    assert.equal(peek.material.depthFunc, GreaterDepth);
    assert.equal(peek.material.depthWrite, false);
    assert.equal(peek.material.depthTest, true);
    assert.equal(peek.material.transparent, true);
    assert.equal(peek.material.side, FrontSide);
    assert.equal(peek.material.polygonOffset, true);
    assert.equal(peek.material.polygonOffsetFactor, -1);
    assert.equal(peek.material.polygonOffsetUnits, -2);
    assert(peek.material.opacity < 0.3 && peek.renderOrder > icon.renderOrder);
    for (const object of groundOf(rig).children) {
        assert.equal((object as Mesh<PlaneGeometry, MeshBasicMaterial>).material.depthFunc, LessEqualDepth);
    }

    assert.equal(body.rotation.order, 'YXZ');
    const heading = Math.PI / 2;
    const pitch = Math.PI / 10;
    const scaleSizes: number[] = [];
    for (const pixelsPerUnit of [5, 8, 20]) {
        update(rig, new Vector3(), 0, { heading, pitch, pixelsPerUnit });
        const length = size.z * body.scale.z * pixelsPerUnit;
        assert(Math.abs(length - 30) <= 1e-6);
        scaleSizes.push(length);
    }
    body.updateMatrix();
    const nose = new Vector3(0, 0, 1).applyEuler(body.rotation);
    assert(nose.distanceTo(new Vector3(Math.cos(pitch), Math.sin(pitch), 0)) <= 1e-6);
    update(rig, new Vector3(), 0, { heading: 0, pitch: -Math.PI / 4 });
    const diveNose = new Vector3(0, 0, 1).applyEuler(body.rotation);
    assert(diveNose.distanceTo(new Vector3(0, -Math.sin(pitch), Math.cos(pitch))) <= 1e-6);

    update(rig, new Vector3(), 0, { pixelsPerUnit: 0.001 });
    assert.equal(body.scale.x, 20);
    update(rig, new Vector3(), 0, { pixelsPerUnit: 500 });
    assert.equal(body.scale.x, 0.55);
    assert.equal(groundOf(rig).scale.x, 1);
    t.diagnostic(`extruded icon L:W:H 1:${size.x.toFixed(2)}:${size.y.toFixed(2)}, ${facets.size} discrete normals, projected sizes ${scaleSizes.map((px) => px.toFixed(1)).join('/')} px, scale clamps 0.55–20`);
});

test('updates all tracker colors and emissive intensities in place while hidden', (t) => {
    const rig = createTrackerCursor([], heightScale, false);
    t.after(rig.dispose);
    const [icon, rim] = bodyOf(rig).children as [Mesh<PlaneGeometry, MeshStandardMaterial[]>, Mesh<PlaneGeometry, MeshBasicMaterial>];
    const [shadow, ring, stem] = groundOf(rig).children as Mesh<PlaneGeometry, MeshBasicMaterial>[];
    const [core, frame] = icon.material;
    const meshes = [icon, rim, shadow, ring, stem];
    const resources = meshes.map(({ material, geometry }) => ({ material, geometry }));
    const mix = .4;
    const between = (day: string, night: string) => new Color().lerpColors(new Color(day), new Color(night), mix);

    rig.setThemeMix(mix);

    assert.equal(rig.group.visible, false);
    assert(core.color.equals(between(styles.trackerCoreDay, styles.trackerCoreNight)));
    assert(core.emissive.equals(between(styles.trackerCoreNight, styles.trackerCoreEmissiveNight)));
    assert(Math.abs(core.emissiveIntensity - .22) < 1e-12);
    assert(frame.color.equals(between(styles.trackerFrameDay, styles.trackerFrameNight)));
    assert(frame.emissive.equals(between(styles.trackerFrameEmissiveDay, styles.trackerFrameEmissiveNight)));
    assert(Math.abs(frame.emissiveIntensity - .096) < 1e-12);
    assert(rim.material.color.equals(between(styles.trackerFrameDay, styles.trackerRimNight)));
    assert(shadow.material.color.equals(between(styles.trackerShadowDay, styles.trackerShadowNight)));
    assert(ring.material.color.equals(between(styles.trackerRingDay, styles.trackerRingNight)));
    assert(stem.material.color.equals(ring.material.color));
    meshes.forEach(({ material, geometry }, index) => {
        assert.equal(material, resources[index].material);
        assert.equal(geometry, resources[index].geometry);
    });
});

test('raycasts nearest visible floor below the cursor', (t) => {
    const ground = floor(2.4);
    const roof = floor(8.01);
    const lower = floor(-8);
    const muted = floor(5.6);
    muted.material.depthWrite = false;
    const hidden = floor(6.4);
    hidden.visible = false;
    const planes = [roof, lower, ground, muted, hidden];
    const rig = createTrackerCursor(planes, heightScale, false);
    t.after(() => {
        rig.dispose();
        for (const mesh of planes) { mesh.geometry.dispose(); mesh.material.dispose(); }
    });
    const base = groundOf(rig);
    const stem = base.children[2];
    const position = new Vector3(1.234, 8, -2.5);
    assert.equal(update(rig, position), true);
    update(rig, position, 800);
    assert(base.visible && stem.visible);
    const error = Math.abs(base.position.y - ground.position.y) / heightScale;
    assert(error <= 0.2);
    assert(Math.abs(stem.position.y + stem.scale.y / 2 - (position.y - base.position.y)) < 1e-8);

    const onGround = new Vector3(1.234, ground.position.y, -2.5);
    update(rig, onGround, 900);
    assert.equal(base.visible, true);
    assert.equal(stem.visible, false);
    ground.visible = false;
    rig.invalidateGround();
    update(rig, onGround, 1000);
    assert.equal(base.visible, false, 'invalidated support is discarded before the next fade-in');
    update(rig, onGround, 1800);
    assert.equal(base.position.y, lower.position.y);

    update(rig, new Vector3(50, 9, 0), 1900);
    assert(base.visible, 'confirmed miss starts a fade');
    update(rig, new Vector3(50, 9, 0), 2700);
    assert.equal(base.visible, false);
    update(rig, undefined, 2800);
    assert.equal(rig.group.visible, false);
    const emptyRig = createTrackerCursor([], heightScale, true);
    t.after(emptyRig.dispose);
    assert.equal(update(emptyRig, position), false);
    assert.equal(groundOf(emptyRig).visible, false);
    t.diagnostic(`ground plane error ${error.toFixed(6)} game units, roof/hidden/muted excluded, void and empty floors hide the ground trio`);
});

test('reveals the tracker stem by game clearance with rendered length inside the compressed gap', (t) => {
    const frame = createLayerFrame(new Box3(new Vector3(-20, 0, -20), new Vector3(20, 2200, 20)), 'indie_dg007');
    const plane = floor(frame.worldY(1000));
    const rig = createTrackerCursor([plane], heightScale, false, frame.gameY);
    t.after(() => { rig.dispose(); plane.geometry.dispose(); plane.material.dispose(); });
    const stem = groundOf(rig).children[2];
    update(rig, frame.world([0, 1000.2, 0]), 0, { reducedMotion: true });
    assert.equal(stem.visible, false);
    const raised = frame.world([0, 1000.5, 0]);
    update(rig, raised, 200, { reducedMotion: true });
    assert.equal(stem.visible, true);
    assert(Math.abs(stem.scale.y - (raised.y - plane.position.y)) < 1e-8);
});

test('ground probes are prefiltered and limited to ten per second with bounded settle motion', (t) => {
    for (const hz of [30, 60, 120]) {
        const plane = floor(0, 400);
        const far = floor(0, 20);
        far.position.x = 700;
        const rig = createTrackerCursor([far, plane], heightScale, false);
        const queries: number[] = [];
        const raycast = MeshBVH.prototype.raycastFirst;
        const trace = t.mock.method(MeshBVH.prototype, 'raycastFirst', function (this: MeshBVH, ...args: Parameters<typeof raycast>) {
            assert.equal(this.geometry, plane.geometry);
            queries.push(args[0].origin.x);
            return raycast.apply(this, args);
        });
        for (let i = 0; i < 3 * hz; i++) {
            const time = i * 1000 / hz;
            update(rig, new Vector3(time * 0.015, 0.8, 0), time, { moving: true });
        }
        assert(queries.every((x, i) => i === 0 || x - queries[i - 1] >= 1.5 - 1e-9));
        let peakRate = 0;
        for (let second = 0; second < 3; second++) {
            const perSecond = queries.filter((x) => x >= second * 15 && x < (second + 1) * 15).length;
            assert(perSecond <= 10);
            peakRate = Math.max(peakRate, perSecond);
        }
        trace.mock.restore();

        const stopped = new Vector3(45, 0.8, 0);
        assert(update(rig, stopped, 3000));
        let lastAnimated = 0;
        let maxBob = 0;
        for (let i = 0; i <= 84; i++) {
            const time = 3000 + i * 1000 / 60;
            if (update(rig, stopped, time)) lastAnimated = time - 3000;
            maxBob = Math.max(maxBob, (bodyOf(rig).position.y - stopped.y) * 8);
        }
        assert(lastAnimated <= 1400 && maxBob <= 1);
        assert.equal(update(rig, stopped, 4500), false);
        update(rig, stopped, 5000, { moving: true, reducedMotion: true });
        assert.equal(update(rig, stopped, 5500, { reducedMotion: true }), false);
        assert.equal(bodyOf(rig).position.y, stopped.y);
        rig.dispose();
        for (const mesh of [plane, far]) { mesh.geometry.dispose(); mesh.material.dispose(); }
        t.diagnostic(`${hz} Hz: ${peakRate} peak ground rays/s, ${lastAnimated.toFixed(1)} ms final pulse frame, ${maxBob.toFixed(3)} CSS px peak bob, reduced motion 0 bob`);
    }
});

test('disposes all owned resources exactly once and leaves terrain owned by the scene', (t) => {
    const terrain = floor(0);
    const rig = createTrackerCursor([terrain], heightScale, false);
    const parent = new Group();
    parent.add(rig.group);
    update(rig, new Vector3());
    const resources = new Set<PlaneGeometry | MeshBasicMaterial | MeshStandardMaterial>();
    rig.group.traverse((object) => {
        if (!(object instanceof Mesh)) return;
        resources.add(object.geometry);
        for (const material of [object.material].flat()) resources.add(material);
    });
    const releases = [...resources].map((resource) => t.mock.method(resource, 'dispose'));
    const external = t.mock.method(terrain.geometry, 'dispose');
    rig.dispose();
    assert.equal(resources.size, 10);
    assert(releases.every((release) => release.mock.callCount() === 1));
    assert.equal(external.mock.callCount(), 0);
    assert.equal(parent.children.length, 0);
    external.mock.restore();
    terrain.geometry.dispose();
    terrain.material.dispose();
    t.diagnostic('4 owned geometries and 6 materials disposed exactly once, terrain retained');
});
