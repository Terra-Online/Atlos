import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Box3, BoxGeometry, DoubleSide, Group, MathUtils, Mesh, MeshBasicMaterial, OrthographicCamera, Plane, PlaneGeometry, Ray, Vector3 } from 'three';
import { createFloorQueries, createTerrainOcclusion, createTrackerQueryBudget, supportRay, type FloorRay } from '../src/scene/region/terrainOcclusion.ts';
import { createTrackerTerrain } from '../src/scene/tracker/trackerTerrain.ts';
import { MeshBVH } from 'three-mesh-bvh';

test('hides anchors behind an opaque deck and reveals them after orbiting or fading the deck', () => {
    const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
    camera.position.z = 30;
    camera.lookAt(0, 0, 0);
    const deck = new PlaneGeometry(10, 10).translate(0, 0, 5);
    const floors = createFloorQueries([]);
    const terrain = createTerrainOcclusion(camera, floors);
    const update = (meshes: Mesh[]) => { floors.sync(meshes); terrain.update(); };
    const behindDeck = new Vector3();
    update([new Mesh(deck)]);
    assert.equal(terrain.hides(behindDeck), true);
    assert.equal(terrain.hides(new Vector3(0, 0, 6)), false);
    assert.equal(terrain.hides(new Vector3(8, 0, 0)), false);
    assert.equal(terrain.hides(new Vector3(0, 0, 4.8)), false);

    update([]);
    assert.equal(terrain.hides(behindDeck), false);
    update([new Mesh(deck)]);
    assert.equal(terrain.hides(behindDeck), true);
    camera.position.z = -30;
    camera.lookAt(0, 0, 0);
    update([new Mesh(deck)]);
    assert.equal(terrain.hides(behindDeck), false);
    deck.dispose();
});

test('ignores geometry clipped at the camera and still intersects a farther deck', () => {
    const camera = new OrthographicCamera(-10, 10, 10, -10, 1, 100);
    camera.position.z = 30;
    camera.lookAt(0, 0, 0);
    const clipped = new PlaneGeometry(10, 10).translate(0, 0, 29.5);
    const deck = new PlaneGeometry(10, 10).translate(0, 0, 5);
    const floors = createFloorQueries([]);
    const terrain = createTerrainOcclusion(camera, floors);
    const update = (meshes: Mesh[]) => { floors.sync(meshes); terrain.update(); };
    const anchor = new Vector3();
    update([new Mesh(clipped)]);
    assert.equal(terrain.hides(anchor), false);
    update([new Mesh(clipped), new Mesh(deck)]);
    assert.equal(terrain.hides(anchor), true);
    clipped.dispose();
    deck.dispose();
});


test('current-floor depth clips the transformed sliced base and shares its tree with annotation queries', (t) => {
    const geometry = new BoxGeometry(10, 6, 10);
    const floor = new Mesh(geometry);
    floor.position.y = 10;
    floor.scale.y = 2;
    const preview = new Mesh(geometry, floor.material);
    preview.position.y = 18;
    const floors = createFloorQueries([floor]);
    t.after(() => { floors.dispose(); geometry.dispose(); floor.material.dispose(); });
    const ray = new Ray(new Vector3(0, 30, 0), new Vector3(0, -1, 0));
    const trace = t.mock.method(MeshBVH.prototype, 'raycastFirst');
    floors.sync([preview], { mesh: floor, min: 3, max: 6 });
    const revision = floors.revision;
    assert.equal(floors.first(ray, 0, 30)?.point.y, 4);
    assert.equal(floors.first(ray, 0, 30, 'annotation')?.object, preview);
    assert.equal(floors.first(new Ray(new Vector3(0, 10, 20), new Vector3(0, 0, -1)), 0, 30), undefined);
    assert.equal(trace.mock.calls[0].this, trace.mock.calls[1].this, 'one tree for the shared geometry');
    floor.position.y = 11;
    floors.sync();
    assert(floors.revision > revision);
    assert.equal(floors.first(ray, 0, 30)?.point.y, 5);
    floor.material.depthWrite = false;
    floors.sync();
    assert.equal(floors.first(ray, 0, 30), undefined);
});

const position = new Vector3(0, 1, 0);
const sample = { revision: 1, position, target: position, yaw: 0, elevation: Math.PI / 6, heading: 0,
    speed: 0, framing: 1, heightScale: 1.6, iconHeight: 0.3, minElevation: 0.05,
    maxElevation: 1.45, radius: 30, near: 0.1, far: 100 };

test('a sustained center obstruction turns once and clearing it leaves the new world angle in place', (t) => {
    const blocker = new Mesh(new BoxGeometry(3, 8, 2));
    blocker.position.set(0, 2, -4);
    const floors = createFloorQueries([blocker]);
    t.after(() => { floors.dispose(); blocker.geometry.dispose(); blocker.material.dispose(); });
    const tracker = createTrackerTerrain(floors.sight);
    for (let time = 0; time < 1250; time += 250) {
        assert.equal(tracker.update(time, sample), time + 250);
        assert.equal(tracker.takeTurn(), undefined);
    }
    tracker.update(1250, sample);
    const turn = tracker.takeTurn();
    assert(turn);
    assert(Math.abs(turn.yaw) >= Math.PI / 4);
    const winner = { ...sample, yaw: turn.yaw, elevation: sample.elevation + turn.elevation };
    assert.equal(tracker.update(1300, { ...winner, turning: true }), Infinity);
    assert.equal(tracker.update(2200, winner), Infinity);
    blocker.visible = false;
    floors.sync();
    assert.equal(tracker.update(3000, { ...winner, revision: 2 }), Infinity);
    assert.equal(tracker.takeTurn(), undefined, 'clear geometry cannot return to neutral');
});

test('an unrelated 60 Hz rotor leaves time for an eight-direction search and a live comparison', (t) => {
    const geometry = new BoxGeometry(3, 8, 2);
    const material = new MeshBasicMaterial({ side: DoubleSide, opacity: 0.48, depthWrite: false });
    const rock = new Mesh(geometry, material);
    rock.position.set(0, 2, -4);
    const rotor = new Mesh(geometry, material);
    rotor.position.set(150, 0, 0);
    const group = new Group().add(rock, rotor);
    const floors = createFloorQueries([]);
    t.after(() => { floors.dispose(); geometry.dispose(); material.dispose(); });
    floors.sync([], null, [rock, rotor]);
    const revision = floors.sightVisibilityRevision;
    const directions = new Set<string>();
    const budgeted: FloorRay = function* (...args) {
        directions.add(args[0].direction.toArray().map((value) => value.toFixed(2)).join(','));
        // Split the search across frames even when a ray misses all bounding boxes.
        yield;
        return yield* floors.sight(...args);
    };
    let candidateChecks = 0;
    const capture = () => {
        const sight = floors.captureSight();
        let checkedCandidate = false;
        const query: FloorRay = function* (...args) {
            if (!checkedCandidate && Math.abs(args[0].direction.x) > 1e-6) {
                checkedCandidate = true;
                candidateChecks++;
            }
            yield;
            return yield* sight.query(...args);
        };
        return { ...sight, query };
    };
    const tracker = createTrackerTerrain(budgeted, floors.support, undefined, capture);
    const frame = { ...sample, revision };
    let turn: ReturnType<typeof tracker.takeTurn>;
    let now = 0;
    for (; now < 3000 && !turn; now += 1000 / 60) {
        const before = floors.sightRevision;
        rotor.rotation.y += 0.1;
        floors.sync();
        assert(floors.sightRevision > before);
        assert.equal(floors.sightVisibilityRevision, revision);
        tracker.update(now, frame);
        turn = tracker.takeTurn();
        if (now < 1250) assert.equal(turn, undefined);
    }
    assert(turn && Math.abs(turn.yaw) >= Math.PI / 4);
    assert.equal(directions.size, 8);
    assert.equal(candidateChecks, 1);
    group.visible = false;
    floors.sync();
    assert(floors.sightVisibilityRevision > revision);
    for (const time of [now, now + 1000 / 60, now + 2000 / 60, now + 3000 / 60]) {
        tracker.update(time, { ...frame, revision: floors.sightVisibilityRevision });
        assert.equal(tracker.takeTurn(), undefined);
    }
    const center = new Ray(position, new Vector3(0, 0, -1));
    assert.equal(floors.sight(center, 0, 20).next().value, undefined);
});

test('multi-frame verification ignores a moving landmark behind the nearest static hit', (t) => {
    const geometry = new BoxGeometry(4, 8, 2);
    const material = new MeshBasicMaterial({ side: DoubleSide });
    const rock = new Mesh(geometry, material);
    rock.position.set(0, 3, -4);
    const rotor = new Mesh(geometry, material);
    rotor.position.set(0, 6, -10);
    // Equal bounds force traversal of all four static meshes before considering the rotor.
    const staticMeshes = [rock, rock.clone(), rock.clone(), rock.clone()];
    const floors = createFloorQueries(staticMeshes);
    floors.sync([], null, [rotor]);
    t.after(() => { floors.dispose(); geometry.dispose(); material.dispose(); });
    const ray = new Ray(new Vector3(0, 1.56, 0), new Vector3(0, 0.5, -Math.sqrt(0.75)));
    const hit = floors.sight(ray, 0.04, 30).next().value;
    assert(hit && staticMeshes.some((mesh) => mesh === hit.object));
    assert(ray.intersectsBox(new Box3().setFromObject(rotor)));

    const budget = createTrackerQueryBudget();
    let candidateChecked = false;
    let verificationFrames = 0;
    const tracker = createTrackerTerrain(floors.sight, floors.support, budget, () => {
        const sight = floors.captureSight();
        const query: FloorRay = function* (...args) {
            const hit = yield* sight.query(...args);
            if (Math.abs(args[0].direction.x) > 1e-6) {
                candidateChecked = true;
            } else if (candidateChecked && hit) {
                // Keep the captured incumbent hit across a frame of landmark motion.
                const firstFrame = frame;
                yield;
                verificationFrames = frame - firstFrame;
            }
            return hit;
        };
        return { ...sight, query };
    });
    let frame = 0;
    let turn: ReturnType<typeof tracker.takeTurn>;
    for (; frame < 180 && !turn; frame++) {
        const now = frame * 1000 / 60;
        budget.beginFrame(now);
        rotor.rotation.y += 0.1;
        floors.sync();
        tracker.update(now, { ...sample, revision: floors.sightVisibilityRevision });
        turn = tracker.takeTurn();
    }
    assert(verificationFrames >= 1);
    assert(turn && Math.abs(turn.yaw) >= Math.PI / 4);
});

test('a sight comparison rejects a completed snapshot when a landmark moves across its rays', (t) => {
    const landmark = new Mesh(new BoxGeometry(2, 4, 2));
    landmark.position.set(0, 1, 5);
    const floors = createFloorQueries([]);
    t.after(() => { floors.dispose(); landmark.geometry.dispose(); landmark.material.dispose(); });
    floors.sync([], null, [landmark]);
    const sight = floors.captureSight();
    const ray = new Ray(position, new Vector3(0, 0, 1));
    let available = false;
    const work = sight.query(ray, 0, 20, () => available);
    assert.equal(work.next().done, false);
    const revision = floors.sightVisibilityRevision;
    landmark.position.x = 5;
    floors.sync();
    available = true;
    assert.equal(work.next().value?.object, landmark);
    assert.equal(floors.sightVisibilityRevision, revision);
    assert.equal(sight.isCurrent(), false);
    assert.equal(floors.sight(ray, 0, 20).next().value, undefined);
});

test('a stale clear incumbent preserves obstruction evidence and the ongoing search', (t) => {
    const geometry = new BoxGeometry(2, 8, 2);
    const material = new MeshBasicMaterial({ side: DoubleSide });
    t.after(() => { geometry.dispose(); material.dispose(); });
    const trace = t.mock.method(MeshBVH.prototype, 'raycast');
    const frameMs = 25;
    const replay = (change?: 'before search' | 'during search' | 'hide during check') => {
        const landmark = new Mesh(geometry, material);
        landmark.position.set(0, 2, -4);
        const floors = createFloorQueries([]);
        t.after(() => floors.dispose());
        const budget = createTrackerQueryBudget();
        const queries: number[] = [];
        let now = 0, searchAt = Infinity, searchRays = 0, staleClears = 0;
        const search: FloorRay = function* (...args) {
            if (++searchRays === 1) searchAt = now;
            yield;
            return yield* floors.sight(...args);
        };
        const terrain = createTrackerTerrain(search, floors.support, budget, () => {
            const sight = floors.captureSight();
            let hits = 0;
            const query: FloorRay = function* (...args) {
                // Suspend even when a landmark has moved completely out of the ray's bounds.
                yield;
                const hit = yield* sight.query(...args);
                if (hit) hits++;
                return hit;
            };
            return { query, isCurrent() {
                const current = sight.isCurrent();
                if (!current && hits === 0) staleClears++;
                return current;
            } };
        });
        const beforeSearch = 3 * (250 + 3 * frameMs);
        let raysAtChange = 0;
        for (; now <= 4500; now += frameMs) {
            const checkAt = change === 'before search' ? beforeSearch : searchAt + 250;
            if (change && now === checkAt) {
                raysAtChange = searchRays;
                if (change !== 'hide during check') landmark.position.x = 10;
            }
            if (change && now === checkAt + frameMs) {
                landmark.position.x = 0;
                if (change === 'hide during check') landmark.visible = false;
            }
            floors.sync([], null, [landmark]);
            budget.beginFrame(now);
            const before = trace.mock.callCount();
            terrain.update(now, { ...sample, revision: floors.sightVisibilityRevision });
            queries.push(trace.mock.callCount() - before);
            assert(queries.at(-1)! <= 8);
            assert(queries.slice(-1000 / frameMs).reduce((sum, count) => sum + count, 0) <= 96);
            const turn = terrain.takeTurn();
            if (turn) return { now, searchRays, raysAtChange, staleClears, turn };
        }
        return { now, searchRays, raysAtChange, staleClears, turn: undefined };
    };

    const baseline = replay();
    assert(baseline.turn && Math.abs(baseline.turn.yaw) >= Math.PI / 4);
    for (const stage of ['before search', 'during search'] as const) {
        const moved = replay(stage);
        assert.equal(moved.staleClears, 1, stage);
        assert.equal(moved.raysAtChange > 0, stage === 'during search');
        assert.deepEqual(moved.turn, baseline.turn);
        assert.equal(moved.searchRays, baseline.searchRays, 'the search runs once without restarting');
        assert(moved.now <= baseline.now + 200, `${stage}: recovery at ${moved.now} ms vs ${baseline.now} ms`);
        t.diagnostic(`${stage}: recovery at ${moved.now} ms, baseline ${baseline.now} ms`);
    }

    const hidden = replay('hide during check');
    assert(hidden.raysAtChange > 0);
    assert.equal(hidden.searchRays, hidden.raysAtChange, 'hiding the landmark cancels the ongoing search');
    assert.equal(hidden.turn, undefined);
});

test('active recovery keeps working when a four-mesh blocker rotates at 60 Hz', (t) => {
    const geometry = new BoxGeometry(9, 8, 2);
    const material = new MeshBasicMaterial({ side: DoubleSide });
    const meshes = Array.from({ length: 4 }, () => new Mesh(geometry, material));
    const rotor = new Group().add(...meshes);
    rotor.position.set(0, 3, -4);
    const floors = createFloorQueries([]);
    floors.sync([], null, meshes);
    t.after(() => { floors.dispose(); geometry.dispose(); material.dispose(); });
    const trace = t.mock.method(MeshBVH.prototype, 'raycast');
    const budget = createTrackerQueryBudget();
    const frame = { ...sample, turning: false, revision: floors.sightVisibilityRevision };
    let now = 0, started = Infinity, searchQueries = 0, stale = false;
    const search: FloorRay = function* (ray, near, far, take = budget.take) {
        started = Math.min(started, now);
        return yield* floors.sight(ray, near, far, () => {
            if (!take()) return false;
            searchQueries++;
            return true;
        });
    };
    const terrain = createTrackerTerrain(search, floors.support, budget, () => {
        const sight = floors.captureSight();
        return { ...sight, isCurrent() {
            const current = sight.isCurrent();
            stale ||= !current;
            return current;
        } };
    });
    const calls: number[] = [];
    let peakFrame = 0, peakSecond = 0, staleFrames = 0, sharedFrames = 0;
    let recovery: { at: number; yaw: number; queries: number } | undefined;
    for (let index = 0; index < 600; index++) {
        now = index * 1000 / 60;
        // Build obstruction evidence first, then start the rotor and trigger a recheck during recovery.
        if (now > started) {
            rotor.rotation.y += 0.02;
            frame.radius = sample.radius + 1.1;
        }
        floors.sync();
        assert.equal(floors.sightVisibilityRevision, frame.revision);
        budget.beginFrame(now);
        const before = trace.mock.callCount();
        const previousQueries = searchQueries;
        stale = false;
        terrain.update(now, frame);
        const count = trace.mock.callCount() - before;
        for (let i = 0; i < count; i++) calls.push(now);
        peakFrame = Math.max(peakFrame, count);
        peakSecond = Math.max(peakSecond, calls.filter((time) => now - time < 1000).length);
        if (stale) {
            staleFrames++;
            if (searchQueries > previousQueries) sharedFrames++;
        }
        const turn = terrain.takeTurn();
        frame.turning = Boolean(turn);
        if (turn) {
            assert(!recovery, 'the stationary camera keeps its recovered angle');
            recovery = { at: now, yaw: turn.yaw, queries: calls.length };
            frame.yaw += turn.yaw;
            frame.elevation += turn.elevation;
        }
        if (recovery && now >= 4000) break;
    }
    t.diagnostic(`search at ${started.toFixed(2)} ms, ` +
        (recovery ? `turn ${MathUtils.radToDeg(recovery.yaw)}° at ${recovery.at.toFixed(2)} ms after ${recovery.queries} queries, ` :
            'no turn, ') +
        `${calls.length} BVH queries through ${now.toFixed(2)} ms (${searchQueries} for search), ` +
        `peaks ${peakFrame}/frame and ${peakSecond}/rolling s, ${staleFrames} stale frames and ${sharedFrames} with search progress`);
    assert(peakFrame <= 8);
    assert(peakSecond <= 96);
    assert(staleFrames > 0, 'the rotating blocker invalidates a completed sight check');
    assert(sharedFrames > 0, 'a stale incumbent completion still lets the active search advance');
    assert(recovery && Math.abs(recovery.yaw) >= Math.PI / 2, 'recovery turns to an open angle');
    assert(recovery.at <= 3000, 'recovery finishes within three seconds');
});

test('overlapping floor and landmark queries share both BVH budgets through cancellation', (t) => {
    const box = new Mesh(new BoxGeometry(30, 30, 30), new MeshBasicMaterial({ side: DoubleSide }));
    const layers = Array.from({ length: 25 }, () => box.clone());
    const floors = createFloorQueries(layers);
    floors.sync([], null, layers.map((mesh) => mesh.clone()));
    t.after(() => { floors.dispose(); box.geometry.dispose(); box.material.dispose(); });
    const first = t.mock.method(MeshBVH.prototype, 'raycastFirst');
    const all = t.mock.method(MeshBVH.prototype, 'raycast');
    const budget = createTrackerQueryBudget();
    const terrain = createTrackerTerrain(floors.sight, floors.support, budget);
    const calls: number[] = [];
    let now = 0, deadline = 0, peakFrame = 0, peakSecond = 0, slept = false;
    const support = floors.support(supportRay(position), 0, Infinity, budget.take);
    while (now < 4500) {
        budget.beginFrame(now);
        const before = first.mock.callCount() + all.mock.callCount();
        const hit = support.next();
        deadline = hit.done ? terrain.update(now, sample) : budget.deadline;
        if (now > 2000 && now < 2020) terrain.cancel();
        const count = first.mock.callCount() + all.mock.callCount() - before;
        for (let i = 0; i < count; i++) calls.push(now);
        peakFrame = Math.max(peakFrame, count);
        const rolling = calls.filter((time) => now - time < 1000).length;
        peakSecond = Math.max(peakSecond, rolling);
        if (rolling === 96 && deadline > now + 17 && Number.isFinite(deadline)) slept = true;
        assert.equal(terrain.takeTurn(), undefined, 'all candidates blocked');
        if (!Number.isFinite(deadline)) break;
        now = Math.max(now + 1000 / 60, deadline);
    }
    assert.equal(peakFrame, 8);
    assert.equal(peakSecond, 96);
    assert(slept);
    assert(calls.length > 96, 'work resumed after the rolling budget reopened');
});

test('a pitch-only winner survives clear observations and cooldown limits the next challenge', () => {
    const mesh = new Mesh();
    for (const sign of [1, -1]) {
        const offset = MathUtils.degToRad(sign * 12);
        let clearDirection = Math.sin(sample.elevation + offset);
        // eslint-disable-next-line require-yield -- This fixture always finishes the query on its first step.
        const terrain = createTrackerTerrain(function* (ray) {
            if (Math.abs(ray.direction.y - clearDirection) > 1e-6) {
                return { object: mesh, point: ray.at(1, new Vector3()), distance: 1 };
            }
        });
        for (let time = 0; time <= 1250; time += 250) terrain.update(time, sample);
        const turn = terrain.takeTurn();
        assert(turn && Math.abs(turn.elevation - offset) < 1e-8);
        const winner = { ...sample, elevation: sample.elevation + turn.elevation };
        terrain.update(1300, { ...winner, turning: true });
        assert.equal(terrain.update(2000, winner), Infinity);
        clearDirection = Math.sin(sample.elevation);
        for (let time = 2250; time < 7000; time += 250) {
            terrain.update(time, { ...winner, revision: 2 });
            assert.equal(terrain.takeTurn(), undefined);
        }
        terrain.update(7000, { ...winner, revision: 2 });
        assert(terrain.takeTurn());
    }
});

test('landmark triangles honor transformed visibility, material groups and clipping and stay outside floor queries', (t) => {
    const floor = new Mesh(new PlaneGeometry(20, 20).rotateX(-Math.PI / 2));
    const geometry = new BoxGeometry(2, 4, 2);
    const material = new MeshBasicMaterial({ side: DoubleSide, depthWrite: false, opacity: 0.48 });
    const transparent = material.clone();
    transparent.opacity = 0;
    const landmark = new Mesh(geometry, Array.from({ length: 6 }, () => material));
    const parent = new Group();
    parent.position.set(5, 3, 0);
    parent.add(landmark);
    const floors = createFloorQueries([floor]);
    t.after(() => {
        floors.dispose();
        geometry.dispose();
        material.dispose();
        transparent.dispose();
        floor.geometry.dispose();
        floor.material.dispose();
    });
    const ray = new Ray(new Vector3(5, 3, 5), new Vector3(0, 0, -1));
    const sight = () => floors.sight(ray, 0, 10).next().value;
    floors.sync([], null, [landmark], false);
    assert.equal(sight()?.object, landmark);
    landmark.material[4] = landmark.material[5] = transparent;
    floors.sync();
    assert.equal(sight(), undefined, 'invisible material groups do not block the ray');
    landmark.material[4] = landmark.material[5] = material;
    floors.sync();
    assert.equal(floors.first(ray, 0, 10), undefined);
    assert.equal(floors.first(ray, 0, 10, 'annotation'), undefined);
    assert.equal(floors.support(supportRay(new Vector3(5, 6, 0)), 0, 10).next().value?.object, floor);
    const revision = floors.sightRevision;
    material.clippingPlanes = [new Plane(new Vector3(0, 1, 0), -4)];
    floors.sync([], null, [landmark], true);
    assert(floors.sightRevision > revision);
    assert.equal(sight(), undefined);
    floors.sync([], null, [landmark], false);
    assert.equal(sight()?.object, landmark);
    parent.visible = false;
    floors.sync();
    assert.equal(sight(), undefined);
    parent.visible = true;
    material.opacity = 0;
    floors.sync();
    assert.equal(sight(), undefined);
    material.opacity = 0.48;
    material.visible = false;
    floors.sync();
    assert.equal(sight(), undefined);
});

test('packet support finds a slightly embedded floor and filters steep or decorative triangles', (t) => {
    const support = new Mesh(new PlaneGeometry(2, 2).rotateX(-Math.PI / 2));
    const rim = support.clone();
    rim.position.y = 0.02;
    rim.userData.trackerSupportIndexCount = 0;
    const underside = new Mesh(new PlaneGeometry(2, 2).rotateX(Math.PI / 2), support.material);
    underside.position.y = 0.03;
    const floors = createFloorQueries([support, rim, underside]);
    t.after(() => { floors.dispose(); support.geometry.dispose(); underside.geometry.dispose(); support.material.dispose(); });
    const hit = floors.support(supportRay(new Vector3(0, -0.01, 0)), 0, Infinity).next().value;
    assert.equal(hit?.object, support);
    assert.equal(hit?.point.y, 0);
});

test('a forward-only blocker and intermittent center hits never start a challenge', () => {
    const mesh = new Mesh();
    const hit = (ray: Ray) => ({ object: mesh, point: ray.at(1, new Vector3()), distance: 1 });
    let blockCenter = false;
    // eslint-disable-next-line require-yield -- The fake ground query always returns immediately.
    const ground = function* (ray: Ray) { return hit(ray); };
    // eslint-disable-next-line require-yield -- The fake sight query always returns immediately.
    const query = function* (ray: Ray) {
        if (ray.origin.z >= 4 || (blockCenter && Math.abs(ray.origin.x) < 0.2)) return hit(ray);
    };
    const terrain = createTrackerTerrain(query, ground);
    assert.equal(terrain.update(0, { ...sample, speed: 5 }), Infinity);
    assert.equal(terrain.takeTurn(), undefined);
    for (let i = 1; i <= 12; i++) {
        blockCenter = i % 3 !== 0;
        terrain.update(i * 250, { ...sample, speed: 5, framing: 1 + i * 0.1 });
        assert.equal(terrain.takeTurn(), undefined);
    }
});
