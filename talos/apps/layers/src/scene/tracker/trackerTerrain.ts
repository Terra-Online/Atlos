import { MathUtils, Ray, Vector3 } from 'three';
import { wrapAngle } from '../shared/motion.ts';
import { createTrackerQueryBudget, supportRay, type FloorQueries, type FloorRay } from '../region/terrainOcclusion.ts';

const { clamp, degToRad } = MathUtils;
const interval = 250;
const challengeAfter = 1250;
const cooldown = 5000;
const yawOffsets = [0, 45, -45, 90, -90, 135, -135, 180].map(degToRad);
const pitchOffset = degToRad(12);

interface Angle {
    yaw: number;
    elevation: number;
}

interface Snapshot extends Angle {
    revision: number;
    position: Vector3;
    heading: number;
    speed: number;
    turning?: boolean;
    framing: number;
    heightScale: number;
    iconHeight: number;
    minElevation: number;
    maxElevation: number;
    target: Vector3;
    radius: number;
    near: number;
    far: number;
}

interface Score extends Angle {
    center: boolean;
    local: number;
    forward: number;
    clearance: number;
    travel: number;
}

type OffsetY = (y: number, metres: number) => number;

function* witnesses(snapshot: Snapshot, ground: FloorRay, take: () => boolean, offsetY?: OffsetY) {
    const { position, heading, speed, heightScale, iconHeight } = snapshot;
    const atOffset = (y: number, metres: number) => offsetY ? offsetY(y, metres) : y + metres * heightScale;
    const raise = (y: number) => Math.max(atOffset(y, 0.35), y + iconHeight);
    const center = position.clone();
    center.y = raise(center.y);
    let forward: Vector3 | undefined;
    if (speed > 0) {
        const ahead = position.clone().addScaledVector(new Vector3(Math.sin(heading), 0, Math.cos(heading)),
            clamp(speed, 4, 8));
        ahead.y = atOffset(ahead.y, 3);
        const support = yield* ground(supportRay(ahead), 0, ahead.y - atOffset(ahead.y, -12), take);
        if (support) {
            forward = support.point;
            forward.y = raise(forward.y);
        }
    }
    return { center, forward };
}

function* visibility(query: FloorRay, sample: Snapshot,
    { center, forward }: { center: Vector3; forward?: Vector3 }, angle: Angle, take: () => boolean,
    stopAtCenterHit = false) {
    // Orthographic rays are parallel. Clip each one at the actual near and far planes.
    const direction = new Vector3().setFromSphericalCoords(1, Math.PI / 2 - angle.elevation, angle.yaw + Math.PI);
    const side = new Vector3(Math.cos(angle.yaw), 0, -Math.sin(angle.yaw));
    const points = [center, center.clone().addScaledVector(side, 1.5), center.clone().addScaledVector(side, -1.5)];
    if (forward) points.push(forward);
    const hits: number[] = [];
    for (const witness of points) {
        const depth = sample.radius + direction.dot(sample.target) - direction.dot(witness);
        const near = Math.max(0.04, depth - sample.far);
        const far = depth - sample.near;
        const hit = far > near ? yield* query(new Ray(witness, direction), near, far, take) : undefined;
        hits.push(hit?.distance ?? Infinity);
        if (stopAtCenterHit && hits.length === 1 && hit) break;
    }
    return { ...angle, center: Number.isFinite(hits[0]), local: hits.slice(0, 3).filter(Number.isFinite).length,
        forward: Number(Number.isFinite(hits[3])), clearance: Math.min(...hits.map((distance) => Math.min(distance, 8))),
        travel: Math.abs(wrapAngle(angle.yaw - sample.yaw)) + 1.75 * Math.abs(angle.elevation - sample.elevation) };
}

const obstructed = (score: Score) => score.center || score.local >= 2;
const compare = (a: Score, b: Score) => Number(a.center) - Number(b.center) || a.local - b.local ||
    a.forward - b.forward || Math.round(b.clearance) - Math.round(a.clearance) || a.travel - b.travel;
const improves = (current: Score, next: Score) => !next.center &&
    (current.center || next.local < current.local || (next.local === current.local && next.forward < current.forward));

function* search(query: FloorRay, ground: FloorRay, sample: Snapshot, take: () => boolean, offsetY?: OffsetY) {
    const points = yield* witnesses(sample, ground, take, offsetY);
    const scores: Score[] = [];
    for (const offset of yawOffsets) {
        scores.push(yield* visibility(query, sample, points, { yaw: sample.yaw + offset, elevation: sample.elevation }, take));
    }
    scores.sort(compare);
    if (scores[0].local > 0) {
        for (const top of scores.slice(0, 2)) {
            for (const offset of [-pitchOffset, pitchOffset]) {
                const elevation = clamp(top.elevation + offset, sample.minElevation, sample.maxElevation);
                if (elevation !== top.elevation) {
                    scores.push(yield* visibility(query, sample, points, { yaw: top.yaw, elevation }, take));
                }
            }
        }
        scores.sort(compare);
    }
    return scores[0];
}

const capture = (sample: Snapshot): Snapshot =>
    ({ ...sample, position: sample.position.clone(), target: sample.target.clone() });
const changed = (a: Snapshot, b: Snapshot) => a.revision !== b.revision ||
    a.position.distanceToSquared(b.position) >= 0.5 ** 2 ||
    Math.abs(wrapAngle(a.yaw - b.yaw)) >= degToRad(4) || Math.abs(a.elevation - b.elevation) >= degToRad(4) ||
    Math.abs(a.framing / b.framing - 1) >= 0.05 || Math.abs(a.radius - b.radius) >= 1 ||
    a.target.distanceToSquared(b.target) >= 1 || a.near !== b.near || a.far !== b.far ||
    Boolean(a.speed) !== Boolean(b.speed) || (a.speed && Math.abs(wrapAngle(a.heading - b.heading)) >= degToRad(12));

export function createTrackerTerrain(query: FloorRay, ground = query, sharedBudget?: ReturnType<typeof createTrackerQueryBudget>,
    captureSight: FloorQueries['captureSight'] = () => ({ query, isCurrent: () => true }), offsetY?: OffsetY) {
    const budget = sharedBudget ?? createTrackerQueryBudget();
    const take = budget.take;
    let revision = -1;
    let last: Snapshot | undefined;
    let incumbent: ReturnType<typeof visibility> | undefined;
    let incumbentSight: ReturnType<typeof captureSight> | undefined;
    let challenge: ReturnType<typeof search> | undefined;
    let verification: ReturnType<typeof verify> | undefined;
    let blockedFor = 0;
    let checkedAt = -Infinity;
    let checkStarted = -Infinity;
    let nextCheck = Infinity;
    let challengeAt = -Infinity;
    let turned = false;
    let turn: Angle | undefined;

    function* check(sight: FloorRay, snapshot: Snapshot) {
        return yield* visibility(sight, snapshot, yield* witnesses(snapshot, ground, take, offsetY), snapshot, take);
    }
    function* recheck(snapshot: Snapshot, winner: Angle) {
        const points = yield* witnesses(snapshot, ground, take, offsetY);
        const candidateSight = captureSight();
        const candidate = yield* visibility(candidateSight.query, snapshot, points, winner, take);
        if (!candidateSight.isCurrent()) return;
        if (candidate.center) return false;
        // A live center hit is sufficient to compare against a candidate with a clear center.
        // Capture the incumbent after scoring the candidate so it can use the latest transforms.
        while (true) {
            const currentSight = captureSight();
            const current = yield* visibility(currentSight.query, snapshot, points, snapshot, take, true);
            if (!candidateSight.isCurrent()) return;
            if (currentSight.isCurrent()) return obstructed(current) && improves(current, candidate);
            // The candidate remains usable while the incumbent waits for another frame.
            yield;
        }
    }
    const verify = (sample: Snapshot, winner: Angle) => {
        const snapshot = capture(sample);
        return { snapshot, winner, work: recheck(snapshot, winner) };
    };
    const clear = () => {
        last = incumbent = challenge = verification = undefined;
        incumbentSight = undefined;
        blockedFor = 0;
        checkedAt = -Infinity;
        nextCheck = Infinity;
        turn = undefined;
    };
    return {
        cancel(reset = false) {
            clear();
            if (reset) {
                challengeAt = -Infinity;
                turned = false;
            }
        },
        takeTurn() {
            const next = turn;
            turn = undefined;
            return next;
        },
        update(now: number, sample: Snapshot): number {
            if (!sharedBudget) budget.beginFrame(now);
            if (sample.turning) {
                clear();
                turned = true;
                return Infinity;
            }
            if (turned) {
                turned = false;
                challengeAt = now + cooldown;
            }
            if (revision !== sample.revision) {
                revision = sample.revision;
                clear();
            }
            // Motion can wake a settled clear check. Blocked sightlines already have a deadline.
            if (!incumbent && nextCheck === Infinity && incumbentSight && !incumbentSight.isCurrent()) {
                nextCheck = checkStarted + interval;
            }
            if (!incumbent && (now >= nextCheck || !last || changed(last, sample))) {
                last = capture(sample);
                checkStarted = now;
                incumbentSight = captureSight();
                incumbent = check(incumbentSight.query, last);
            }
            if (incumbent) {
                const result = incumbent.next();
                if (!result.done) return budget.deadline;
                incumbent = undefined;
                if (!incumbentSight!.isCurrent()) {
                    // Give pending recovery this frame's remaining budget and keep its next check on cadence.
                    nextCheck = challenge || verification ? now + interval : now;
                } else if (changed(last!, sample)) {
                    blockedFor = 0;
                    checkedAt = -Infinity;
                    return now;
                } else if (!obstructed(result.value)) {
                    blockedFor = 0;
                    checkedAt = -Infinity;
                    challenge = verification = undefined;
                    return nextCheck = Infinity;
                } else {
                    // Time spent waiting for budget contributes no obstruction evidence.
                    if (Number.isFinite(checkedAt)) blockedFor += Math.min(interval, checkStarted - checkedAt);
                    checkedAt = now;
                    nextCheck = now + interval;
                    if (blockedFor >= challengeAfter && now >= challengeAt && !challenge && !verification) {
                        challenge = search(query, ground, capture(sample), take, offsetY);
                    }
                }
            }
            if (challenge) {
                const result = challenge.next();
                if (!result.done) return Math.min(nextCheck, budget.deadline);
                challenge = undefined;
                if (result.value.center) {
                    challengeAt = now + cooldown;
                    return nextCheck;
                }
                verification = verify(sample, result.value);
            }
            if (verification) {
                if (changed(verification.snapshot, sample)) {
                    verification = verify(sample, verification.winner);
                }
                const result = verification.work.next();
                if (!result.done) return Math.min(nextCheck, budget.deadline);
                if (result.value === undefined) {
                    verification = verify(sample, verification.winner);
                    return Math.min(nextCheck, budget.deadline);
                }
                const { winner } = verification;
                verification = undefined;
                if (result.value) {
                    turn = { yaw: wrapAngle(winner.yaw - sample.yaw), elevation: winner.elevation - sample.elevation };
                    blockedFor = 0;
                    turned = true;
                    return now;
                }
                challengeAt = now + cooldown;
            }
            return nextCheck;
        },
    };
}
