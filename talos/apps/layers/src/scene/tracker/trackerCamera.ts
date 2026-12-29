import { MathUtils, Spherical, Vector3 } from 'three';
import { nearestAngle, Spring, wrapAngle } from '../shared/motion.ts';
import type { Position } from '../../model/region';
import type { LocatorViewMode } from '@/store/locator';

export interface TrackerSample {
    level: string;
    position: Position;
    sequence: number;
    receivedAtMs: number;
}

export interface TrackerView {
    follow: boolean;
    centerOnPosition: boolean;
    returnId: number;
    mode?: LocatorViewMode;
    bindingKey?: string;
    preferences?: TrackerPreferences;
}

export interface TrackerPreferences {
    yaw: number;
    elevation: number;
    zoomRatio: number;
}

export type TrackerSupport = { status: 'hit'; clearance: number } | { status: 'miss' };

interface Pose {
    eye: Vector3;
    target: Vector3;
    zoom: number;
}

interface Frame {
    width: number;
    height: number;
    left: number;
    bottom: number;
    frameHeight: number;
    minZoom: number;
    maxZoom: number;
    reducedMotion: boolean;
    minPolarAngle?: number;
    maxPolarAngle?: number;
}

interface Options {
    world: (position: Position) => Vector3;
    heightScale: number;
    span: number;
    defaultHeading: number;
    defaultElevation?: number;
}

export interface ManualChannels {
    orbit?: boolean;
    zoom?: boolean;
}

const { clamp, degToRad, lerp } = MathUtils;
const angleEpsilon = 0.0001;
const stepTime = 1 / 120;
const up = new Vector3(0, 1, 0);
const axes = ['x', 'y', 'z'] as const;
const springs = () => axes.map(() => new Spring(0));
const vector = (channels: Spring[], out: Vector3) => out.set(channels[0].value, channels[1].value, channels[2].value);
const snapVector = (channels: Spring[], value: Vector3) =>
    axes.forEach((axis, index) => channels[index].snap(value[axis]));
const moved = ([x, y, z]: Position, [a, b, c]: Position) =>
    Math.hypot(x - a, z - c) >= 0.20 - 1e-9 || Math.abs(y - b) >= 0.40 - 1e-9;

export function trackerZoom(frame: Omit<Frame, 'reducedMotion'>) {
    return clamp(frame.frameHeight * Math.min(frame.width - frame.left, frame.height - frame.bottom) /
        (100 * frame.height), frame.minZoom, frame.maxZoom);
}

export function createTrackerCamera({ world, span, heightScale, defaultHeading, defaultElevation = degToRad(30) }: Options) {
    const orbitRadius = Math.max(1, 2 * span);
    let view: TrackerView = { follow: false, centerOnPosition: true, returnId: 0 };
    let following = false;
    let oneShot = false;
    let ownership: 'auto' | 'free' | 'returning' = 'auto';
    let seed = true;
    let centerOnce = true;
    let held = false;
    let settling = false;
    let manualAnchor: TrackerSample | undefined;
    let movedDuringGesture = false;
    let manualChannels: ManualChannels = {};
    let manualStart: Spherical | undefined;
    let manualZoom = 1;
    let manualFlight = false;
    let worldYaw = defaultHeading;
    let preferredElevation = defaultElevation;
    let zoomRatio = 1;

    let sample: TrackerSample | undefined;
    let motionSample: { dy: number; vy: number } | undefined;
    let supportSample: TrackerSample | undefined;
    let nearbySupport = false;
    let highClearances = 0;
    let strongVertical = 0;
    let flight: 'grounded' | 'airborne' | 'landing' = 'grounded';
    let landingAt = Infinity;
    let automaticTurn = false;
    let incumbent: Pick<TrackerPreferences, 'yaw' | 'elevation'> | undefined;
    let clock: number | undefined;
    let remainder = 0;
    let frame: Frame | undefined;
    let writing = false;
    const display = new Vector3();
    const actualPosition = new Vector3();
    const destination = new Vector3();
    const min = new Vector3();
    const max = new Vector3();
    const position = springs();
    const cursorYaw = new Spring(defaultHeading);
    const cursorPitch = new Spring(0);
    let cursorHeading = defaultHeading;
    let desiredPitch = 0;
    let hasHeading = false;
    let cadence = 1;
    let movingUntil = -Infinity;
    let horizontalSpeed = 0;

    const yaw = new Spring(defaultHeading);
    const elevation = new Spring(defaultElevation);
    const radius = new Spring(orbitRadius);
    const logZoom = new Spring(0);
    const left = new Spring(0);
    const bottom = new Spring(0);
    const offset = springs();
    const base = springs();
    const right = new Vector3();
    const screenUp = new Vector3();
    const depth = new Vector3();
    const lead = new Vector3();
    const correction = new Vector3();
    const basePoint = new Vector3();
    const delta = new Vector3();
    const goal = new Vector3();
    const pose = { eye: new Vector3(), target: new Vector3(), zoom: 1 };
    const rendered = { position: new Vector3(), target: new Vector3(), yaw: 0, elevation: 0, radius: 1,
        zoom: 0, heading: 0, pitch: 0, time: 0 };
    // Retargets can insert a partial step between normal ticks. Keep enough history
    // to interpolate one tick behind the clock across either kind of boundary.
    const history = Array.from({ length: 4 }, () => ({
        ...rendered, position: new Vector3(), target: new Vector3(),
    }));
    let historyIndex = 0;
    let historyCount = 0;

    const wantsCamera = () => (following || oneShot) && ownership !== 'free';
    const canTrack = () => wantsCamera() && !held && Boolean(sample);
    const moving = (time: number) => time < movingUntil;
    const minElevation = (f: Frame) => Math.PI / 2 - (f.maxPolarAngle ?? Math.PI / 2);
    const maxElevation = (f: Frame) => Math.PI / 2 - (f.minPolarAngle ?? 0);
    const normalElevation = (f: Frame) => clamp(preferredElevation, minElevation(f), maxElevation(f));
    const flightElevation = (f: Frame) => clamp(degToRad(74), minElevation(f),
        Math.max(minElevation(f), maxElevation(f) - degToRad(1)));

    const read = (out: typeof rendered) => {
        out.position.copy(actualPosition);
        out.heading = cursorYaw.value;
        out.pitch = cursorPitch.value;
        out.yaw = yaw.value;
        out.elevation = elevation.value;
        out.radius = radius.value;
        out.zoom = logZoom.value;
        vector(offset, out.target).add(view.centerOnPosition || centerOnce ? actualPosition : vector(base, basePoint));
    };

    const record = (time: number, reset = false) => {
        if (reset) historyCount = 0;
        if (historyCount && time - history[historyIndex].time < 1e-6) return;
        historyIndex = (historyIndex + 1) % history.length;
        historyCount = Math.min(historyCount + 1, history.length);
        const entry = history[historyIndex];
        read(entry);
        entry.time = time;
    };

    const resetFlight = () => {
        flight = 'grounded';
        motionSample = supportSample = undefined;
        nearbySupport = false;
        highClearances = strongVertical = 0;
        landingAt = Infinity;
    };

    const tick = (time: number, dt: number, instant: boolean) => {
        if (!sample) return false;
        if (flight === 'airborne' && time > sample.receivedAtMs + 4000) {
            resetFlight();
            flight = 'landing';
        }
        const active = moving(time);
        const move = (channel: Spring, to: number, smooth: number, error = angleEpsilon, speed = error, rate = Infinity) => {
            if (instant) channel.snap(to);
            else channel.step(to, dt, smooth, rate, error, speed);
            return !channel.settled(to, error, speed);
        };

        let cursorBusy = false;
        for (const [index, axis] of axes.entries()) {
            const channel = position[index];
            cursorBusy = move(channel, destination[axis], clamp(0.55 * cadence, 0.28, 0.78), 0.01, 0.03) || cursorBusy;
            channel.constrain(min[axis], max[axis]);
        }
        vector(position, actualPosition);
        cursorBusy = move(cursorYaw, cursorHeading, 0.07) || cursorBusy;
        cursorBusy = move(cursorPitch, active ? desiredPitch : 0, 0.18) || cursorBusy;
        if (flight === 'airborne' && supportSample === sample && time >= landingAt) {
            flight = 'landing';
            landingAt = Infinity;
        }
        if (!frame || !writing) return cursorBusy;
        const f = frame;
        const airborne = flight === 'airborne' && !f.reducedMotion;
        const aimYaw = nearestAngle(worldYaw, yaw.value);
        const yawBusy = move(yaw, aimYaw, 0.8, angleEpsilon, angleEpsilon, degToRad(25));
        const pitchBusy = move(elevation, airborne ? flightElevation(f) : normalElevation(f),
            airborne ? 0.45 : 0.9, angleEpsilon, angleEpsilon, degToRad(airborne ? 40 : 12));
        let cameraBusy = yawBusy || pitchBusy;
        elevation.constrain(minElevation(f), maxElevation(f));
        cameraBusy = move(radius, orbitRadius, 0.27) || cameraBusy;
        const zoom = clamp(trackerZoom(f) * zoomRatio, f.minZoom, f.maxZoom);
        const targetZoom = airborne ? zoom * 1.30 : zoom;
        const zoomBusy = move(logZoom, Math.log(targetZoom), airborne ? 0.35 : flight === 'landing' ? 0.7 : 0.28);
        cameraBusy = zoomBusy || cameraBusy;
        if (flight === 'landing' && !pitchBusy && !zoomBusy) flight = 'grounded';
        if (automaticTurn && !yawBusy && !pitchBusy) {
            automaticTurn = false;
            incumbent = undefined;
        }
        cameraBusy = move(left, f.left, 0.25, 0.02) || cameraBusy;
        cameraBusy = move(bottom, f.bottom, 0.25, 0.02) || cameraBusy;

        depth.setFromSphericalCoords(1, Math.PI / 2 - elevation.value, yaw.value + Math.PI);
        right.crossVectors(up, depth).normalize();
        screenUp.crossVectors(depth, right);
        const ppu = f.height * Math.exp(logZoom.value) / f.frameHeight;
        const tolerance = 0.25 / (Math.sqrt(3) * ppu);
        const targetSpeed = tolerance;
        const distance = active && flight !== 'airborne' && !f.reducedMotion ? Math.min(6, 0.35 * horizontalSpeed) : 0;
        lead.set(Math.sin(cursorHeading) * distance, 0, Math.cos(cursorHeading) * distance);
        const centered = centerOnce || view.centerOnPosition;
        if (centered) lead.copy(depth).multiplyScalar(lead.dot(depth));
        correction.copy(lead).addScaledVector(right, -left.value / (2 * ppu))
            .addScaledVector(screenUp, -bottom.value / (2 * ppu));
        if (!centered) {
            vector(base, basePoint);
            delta.copy(actualPosition).sub(basePoint).sub(lead);
            const x = delta.dot(right), y = delta.dot(screenUp);
            const xLimit = Math.max(1, f.width - left.value) / (4 * ppu);
            const yLimit = Math.max(1, f.height - bottom.value) / (4 * ppu);
            goal.copy(basePoint).addScaledVector(right, x - clamp(x, -xLimit, xLimit))
                .addScaledVector(screenUp, y - clamp(y, -yLimit, yLimit));
            for (const [index, axis] of axes.entries()) {
                cameraBusy = move(base[index], goal[axis], 0.20, tolerance * 0.01, targetSpeed) || cameraBusy;
            }
        }
        for (const [index, axis] of axes.entries()) {
            cameraBusy = move(offset[index], correction[axis], ownership === 'returning' ? 0.27 : 0.25,
                tolerance, targetSpeed) || cameraBusy;
        }
        if (!cameraBusy && centerOnce) {
            snapVector(base, actualPosition);
            centerOnce = false;
        }
        return cursorBusy || cameraBusy;
    };

    let busy = false;
    const advance = (now: number, event = false) => {
        if (clock === undefined) clock = now;
        now = Math.max(clock, now);
        const elapsed = (now - clock) / 1000;
        clock = now;
        if (!sample) return;
        if (elapsed > 2 || frame?.reducedMotion) {
            busy = tick(now, 0, true);
            remainder = 0;
            record(now, true);
            return;
        }
        remainder += elapsed;
        while (remainder + 1e-10 >= stepTime) {
            remainder = Math.max(0, remainder - stepTime);
            const stepAt = now - remainder * 1000;
            busy = tick(stepAt, stepTime, false);
            record(stepAt);
        }
        if (event && remainder > 1e-9) {
            busy = tick(now, remainder, false);
            remainder = 0;
            record(now);
        }
    };

    const resetPreferences = (preferences?: TrackerPreferences) => {
        worldYaw = preferences?.yaw ?? defaultHeading;
        preferredElevation = preferences?.elevation ?? defaultElevation;
        zoomRatio = preferences?.zoomRatio ?? 1;
        automaticTurn = false;
        incumbent = undefined;
    };

    const startReturn = () => {
        ownership = 'returning';
        seed = centerOnce = true;
        writing = false;
    };

    const returnAfterMovement = () => {
        if (!held && !settling && movedDuringGesture && ownership === 'free') {
            startReturn();
            return true;
        }
        return false;
    };

    let changedOrbit = false;
    const settleManual = (current: Pose, f: Frame | undefined) => {
        if (!manualStart || !f) return;
        const orbit = new Spherical().setFromVector3(delta.copy(current.eye).sub(current.target));
        const turn = wrapAngle(orbit.theta - manualStart.theta);
        const tilt = manualStart.phi - orbit.phi;
        if (manualChannels.orbit && (Math.abs(turn) > angleEpsilon || Math.abs(tilt) > angleEpsilon)) {
            worldYaw = nearestAngle(orbit.theta - Math.PI, worldYaw);
            preferredElevation = clamp(manualFlight ? preferredElevation + tilt : Math.PI / 2 - orbit.phi,
                minElevation(f), maxElevation(f));
            automaticTurn = false;
            incumbent = undefined;
            changedOrbit = true;
        }
        if (manualChannels.zoom && Math.abs(Math.log(current.zoom / manualZoom)) > angleEpsilon) {
            const baseline = trackerZoom(f);
            const ratio = manualFlight ? zoomRatio * current.zoom / manualZoom : current.zoom / baseline;
            zoomRatio = Math.min(ratio, f.maxZoom / baseline);
        }
        manualStart = undefined;
        manualChannels = {};
    };

    const seedPose = (current: Pose, f: Frame) => {
        if (ownership === 'returning') settleManual(current, f);
        const orbit = new Spherical().setFromVector3(delta.copy(current.eye).sub(current.target));
        yaw.snap(nearestAngle(orbit.theta - Math.PI, worldYaw));
        elevation.snap(Math.PI / 2 - orbit.phi);
        radius.snap(orbit.radius);
        logZoom.snap(Math.log(current.zoom));
        snapVector(offset, delta.copy(current.target).sub(actualPosition));
        left.snap(f.left);
        bottom.snap(f.bottom);
        centerOnce = true;
        seed = false;
        const resetTerrain = changedOrbit;
        changedOrbit = false;
        return resetTerrain;
    };

    return {
        get position() { return sample ? display : undefined; },
        get destination() { return sample ? destination : undefined; },
        get ownsCamera() { return canTrack(); },
        get isGestureHeld() { return held; },
        get isFree() { return ownership === 'free'; },
        get currentSample() { return sample; },
        get preferences(): TrackerPreferences {
            return { yaw: incumbent?.yaw ?? worldYaw, elevation: incumbent?.elevation ?? preferredElevation, zoomRatio };
        },
        setTerrain(yawOffset: number, elevationOffset: number) {
            if (yawOffset || elevationOffset) {
                incumbent = { yaw: worldYaw, elevation: preferredElevation };
                worldYaw = nearestAngle(rendered.yaw + yawOffset, worldYaw);
                preferredElevation = rendered.elevation + elevationOffset;
                automaticTurn = true;
            }
        },
        terrainFrame() {
            if (!frame || !canTrack() || frame.reducedMotion || flight !== 'grounded') return;
            return {
                position: display, heading: cursorHeading, speed: hasHeading && moving(rendered.time) ? horizontalSpeed : 0,
                heightScale, turning: automaticTurn,
                yaw: rendered.yaw, elevation: rendered.elevation, minElevation: minElevation(frame),
                maxElevation: maxElevation(frame), framing: pose.zoom,
                target: pose.target, radius: rendered.radius,
            };
        },
        hold() {
            if (!following || !view.centerOnPosition || held) return;
            held = true;
            if (!settling) {
                manualAnchor = sample;
                movedDuringGesture = false;
            }
            settling = false;
            writing = false;
            if (ownership !== 'free') seed = true;
        },
        beginManual(channels: ManualChannels, current: Pose) {
            if (!following || !view.centerOnPosition) return false;
            if (!held && !settling) {
                manualAnchor = sample;
                movedDuringGesture = false;
            }
            ownership = 'free';
            if (!manualStart) {
                manualStart = new Spherical().setFromVector3(delta.copy(current.eye).sub(current.target));
                manualZoom = current.zoom;
                manualFlight = flight !== 'grounded' && !frame?.reducedMotion;
            }
            seed = true;
            writing = false;
            manualChannels.orbit ||= channels.orbit;
            manualChannels.zoom ||= channels.zoom;
            return true;
        },
        release(settleOrbit = false, current?: Pose) {
            if (!held) return;
            held = false;
            settling = settleOrbit && ownership === 'free';
            if (!settling && current) settleManual(current, frame);
            returnAfterMovement();
        },
        finishOrbit(current?: Pose) {
            if (!settling) return false;
            settling = false;
            if (current) settleManual(current, frame);
            return returnAfterMovement();
        },
        setSample(next: TrackerSample | null) {
            if (!next) {
                if (!sample) return false;
                sample = undefined;
                seed = centerOnce = true;
                writing = false;
                movingUntil = -Infinity;
                resetFlight();
                return 'reset';
            }
            const prior = sample;
            if (prior?.level === next.level &&
                (next.sequence <= prior.sequence || next.receivedAtMs < prior.receivedAtMs)) return false;

            advance(next.receivedAtMs, true);
            const dt = prior ? (next.receivedAtMs - prior.receivedAtMs) / 1000 : 0;
            const [x, y, z] = next.position;
            const dx = prior ? x - prior.position[0] : 0;
            const dy = prior ? y - prior.position[1] : 0;
            const dz = prior ? z - prior.position[2] : 0;
            const horizontal = Math.hypot(dx, dz);
            const horizon = Math.min(dt, 2);
            const sameLevel = prior?.level === next.level;
            const teleport = sameLevel && (horizontal > Math.max(80, 45 * horizon) || Math.abs(dy) > Math.max(120, 75 * horizon));
            const discontinuity = !sameLevel || teleport;
            const gap = dt > 4;
            sample = next;
            motionSample = undefined;
            if (held || ownership === 'free') {
                const anchor = manualAnchor ??= next;
                if (teleport || (anchor.level === next.level && moved(next.position, anchor.position))) {
                    movedDuringGesture = true;
                    returnAfterMovement();
                }
            }
            if (gap || discontinuity) {
                cadence = 1;
                horizontalSpeed = 0;
                movingUntil = -Infinity;
                hasHeading = false;
                desiredPitch = 0;
                resetFlight();
                position.forEach((channel) => { channel.velocity = 0; });
            }
            const previousGoal = destination.clone();
            destination.copy(world(next.position));
            min.copy(actualPosition).min(previousGoal).min(destination);
            max.copy(actualPosition).max(previousGoal).max(destination);
            if (discontinuity) {
                snapVector(position, destination);
                actualPosition.copy(destination);
                display.copy(destination);
                min.copy(destination);
                max.copy(destination);
                cursorHeading = nearestAngle(teleport ? cursorYaw.value : defaultHeading, cursorYaw.value);
                cursorYaw.snap(cursorHeading);
                cursorPitch.snap(0);
                if (wantsCamera()) startReturn();
                record(clock ?? next.receivedAtMs, true);
                return 'reset';
            }
            if (gap) return 'sample';

            if (horizontal >= 0.15 - 1e-9) {
                cursorHeading = nearestAngle(Math.atan2(dx, -dz), rendered.heading);
                hasHeading = true;
            }
            if (dt > 0) {
                motionSample = { dy, vy: dy / dt };
                if (moved(next.position, prior.position)) cadence = 0.75 * cadence + 0.25 * clamp(dt, 0.5, 1.5);
                horizontalSpeed = horizontal >= 0.15 - 1e-9 ? horizontal / dt : 0;
                if (horizontalSpeed || Math.abs(dy) >= 0.15) {
                    movingUntil = (clock ?? next.receivedAtMs) + 1250 * dt;
                }
            }
            desiredPitch = clamp(Math.atan2(destination.y - previousGoal.y, Math.max(horizontal, 0.15)),
                -degToRad(18), degToRad(18));
            return 'sample';
        },
        invalidateSupport() {
            supportSample = undefined;
            nearbySupport = false;
            highClearances = strongVertical = 0;
            landingAt = Infinity;
        },
        setSupport(packet: TrackerSample, support: TrackerSupport, time: number) {
            if (packet !== sample || packet === supportSample) return false;
            if (supportSample && packet.sequence !== supportSample.sequence + 1) {
                highClearances = strongVertical = 0;
                landingAt = Infinity;
            }
            supportSample = packet;
            const clearance = support.status === 'hit' ? support.clearance : undefined;
            const { dy, vy } = motionSample ?? { dy: 0, vy: Infinity };
            const low = clearance !== undefined && clearance <= 0.65;
            const high = clearance !== undefined && clearance >= 2.5;
            const strong = support.status === 'miss' && Math.abs(vy) >= 4 && Math.abs(dy) >= 2;
            const direction = strong ? Math.sign(dy) : 0;
            strongVertical = direction && (Math.sign(strongVertical) === direction ? strongVertical + direction : direction);
            highClearances = high && nearbySupport ? highClearances + 1 : 0;
            if (clearance !== undefined && clearance < 1.8) nearbySupport = true;
            const launch = !!motionSample && (
                (clearance !== undefined && clearance >= 1.8 && Math.abs(dy) >= 1 && Math.abs(vy) >= 1.8) ||
                highClearances >= 2 || Math.abs(strongVertical) >= 2);
            if (flight !== 'airborne' && launch) {
                if (automaticTurn) {
                    worldYaw = rendered.yaw;
                    preferredElevation = rendered.elevation;
                    yaw.snap(worldYaw);
                    automaticTurn = false;
                    incumbent = undefined;
                }
                flight = 'airborne';
                landingAt = Infinity;
                return true;
            }
            if (flight !== 'airborne') return false;
            if (motionSample && low && Math.abs(vy) <= 1.2 && !launch) {
                if (!Number.isFinite(landingAt)) landingAt = time + 600;
            } else {
                landingAt = Infinity;
            }
            return true;
        },
        setView(next: TrackerView) {
            const bindingChanged = next.bindingKey !== view.bindingKey;
            if (next.follow === view.follow && next.returnId === view.returnId &&
                next.centerOnPosition === view.centerOnPosition && next.mode === view.mode && !bindingChanged) return false;
            const explicit = next.returnId > 0 && next.returnId !== view.returnId;
            if (bindingChanged) {
                sample = manualAnchor = undefined;
                ownership = 'auto';
                held = settling = movedDuringGesture = writing = false;
                manualStart = undefined;
                manualChannels = {};
                manualZoom = 1;
                movingUntil = -Infinity;
                resetFlight();
                resetPreferences(next.preferences);
                seed = centerOnce = true;
                oneShot = explicit && !next.follow;
            } else if (explicit || (next.follow && !view.follow)) {
                manualChannels = {};
                oneShot = explicit && !next.follow;
                startReturn();
            } else if (!next.follow || (!next.centerOnPosition && held)) {
                ownership = 'auto';
                oneShot = false;
                held = settling = movedDuringGesture = false;
                manualAnchor = undefined;
                writing = false;
            } else if (next.centerOnPosition !== view.centerOnPosition) startReturn();
            if (next.mode === 'off') resetPreferences();
            following = next.follow;
            view = next;
            return true;
        },
        detach() {
            if (!following && !oneShot) return false;
            following = oneShot = held = settling = movedDuringGesture = writing = false;
            manualAnchor = undefined;
            manualStart = undefined;
            manualChannels = {};
            ownership = 'auto';
            return true;
        },
        update(time: number, nextFrame: Frame, current: Pose, canWrite = true) {
            const owns = canWrite && canTrack();
            if (nextFrame.reducedMotion && automaticTurn) {
                worldYaw = rendered.yaw;
                preferredElevation = rendered.elevation;
                automaticTurn = false;
                incumbent = undefined;
            }
            // Advance with the previous layout and ownership before applying this frame's inputs.
            if (!owns) writing = false;
            advance(time);
            const takingOwnership = owns && (!writing || seed);
            const resetTerrain = takingOwnership && seedPose(current, nextFrame);
            writing = owns;
            frame = { ...nextFrame };
            if (!sample) return { position: undefined, pose: undefined, heading: cursorYaw.value, pitch: 0,
                moving: false, resetTerrain: false, animating: false, deadline: Infinity };
            busy = tick(time, 0, frame.reducedMotion);
            if (takingOwnership || frame.reducedMotion) {
                remainder = 0;
                record(clock ?? time, true);
            }
            read(rendered);
            let from = rendered, to = rendered, alpha = 1;
            if (busy && historyCount && !takingOwnership && !frame.reducedMotion) {
                const presentation = (clock ?? time) - stepTime * 1000;
                to = history[historyIndex];
                from = to;
                for (let i = 1; i < historyCount; i++) {
                    from = history[(historyIndex + history.length - i) % history.length];
                    if (from.time <= presentation) break;
                    to = from;
                }
                if (from !== to) alpha = clamp((presentation - from.time) / (to.time - from.time), 0, 1);
            }
            display.copy(from.position).lerp(to.position, alpha);
            rendered.heading = lerp(from.heading, to.heading, alpha);
            rendered.yaw = lerp(from.yaw, to.yaw, alpha);
            rendered.elevation = lerp(from.elevation, to.elevation, alpha);
            rendered.radius = lerp(from.radius, to.radius, alpha);
            rendered.time = time;
            let result: Pose | undefined;
            if (owns) {
                pose.target.copy(from.target).lerp(to.target, alpha);
                pose.eye.setFromSphericalCoords(lerp(from.radius, to.radius, alpha),
                    Math.PI / 2 - lerp(from.elevation, to.elevation, alpha),
                    lerp(from.yaw, to.yaw, alpha) + Math.PI).add(pose.target);
                pose.zoom = Math.exp(lerp(from.zoom, to.zoom, alpha));
                if (takingOwnership && !frame.reducedMotion) {
                    pose.eye.copy(current.eye);
                    pose.target.copy(current.target);
                    pose.zoom = current.zoom;
                }
                result = pose;
                if (!busy && ownership === 'returning') {
                    ownership = 'auto';
                    oneShot = false;
                }
            }
            const active = moving(time) && !frame.reducedMotion;
            return { position: display, heading: lerp(from.heading, to.heading, alpha),
                pitch: lerp(from.pitch, to.pitch, alpha), moving: active,
                pose: result, resetTerrain, animating: !frame.reducedMotion && busy,
                deadline: Math.min(active ? movingUntil : Infinity, supportSample === sample ? landingAt : Infinity,
                    flight === 'airborne' ? sample.receivedAtMs + 4000 : Infinity) };
        },
    };
}
