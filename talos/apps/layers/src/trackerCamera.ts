import { MathUtils, Spherical, Vector3 } from 'three';
import type { Position } from './region';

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
}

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
}

interface Options {
    world: (position: Position) => Vector3;
    heightScale: number;
    span: number;
    defaultHeading: number;
}

type Return = 'explicit' | 'follow';
interface Flight {
    orbit: Spherical;
    target: Vector3;
    zoom: number;
    elapsed: number;
    reason: Return;
}

const { clamp, degToRad, lerp } = MathUtils;
const elevation = degToRad(30);
const fallingElevation = degToRad(42);
const maxTurnRate = degToRad(75);
const angleEpsilon = 0.0001;
const positionEpsilon = 0.0001;
const up = new Vector3(0, 1, 0);
const wrap = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));
const ease = (t: number) => t * t * (3 - 2 * t);
const blend = (dt: number, halfLife: number) => 1 - 2 ** (-dt / halfLife);
const forward = (pose: Pose, fallback: number) => {
    const x = pose.target.x - pose.eye.x, z = pose.target.z - pose.eye.z;
    return Math.hypot(x, z) > positionEpsilon ? Math.atan2(x, z) : fallback;
};

class Spring {
    value: number;
    velocity = 0;

    constructor(value: number) {
        this.value = value;
    }

    snap(value: number) {
        this.value = value;
        this.velocity = 0;
    }

    step(target: number, dt: number, smoothTime: number, maxRate = Infinity, epsilon = positionEpsilon) {
        const error = this.value - target;
        if (Math.abs(error) <= epsilon && Math.abs(this.velocity) <= epsilon) {
            this.snap(target);
            return;
        }
        // Exact critically damped step. Keep velocity consistent with a rate-limited step.
        const frequency = 2 / smoothTime;
        const decay = Math.exp(-frequency * dt);
        const slope = this.velocity + frequency * error;
        const change = (error + slope * dt) * decay - error;
        const step = clamp(change, -maxRate * dt, maxRate * dt);
        this.value += step;
        this.velocity = step === change ? (this.velocity - frequency * slope * dt) * decay : step / dt;
    }
}

export function trackerZoom(frame: Omit<Frame, 'reducedMotion'>) {
    return clamp(frame.frameHeight * Math.min(frame.width - frame.left, frame.height - frame.bottom) /
        (100 * frame.height), frame.minZoom, frame.maxZoom);
}

export function createTrackerCamera({ world, span, heightScale, defaultHeading }: Options) {
    const radius = Math.max(1, 2 * span);
    let view: TrackerView = { follow: false, centerOnPosition: true, returnId: 0 };
    let chasing = false;
    let returnPending: Return | undefined;
    let sample: TrackerSample | undefined;
    let previousTime: number | undefined;
    let flight: Flight | undefined;

    const display = new Vector3();
    const from = new Vector3();
    const destination = new Vector3();
    const displacement = new Vector3();
    let packetAge = 0;
    let duration = 0;
    let speedHold = 0;
    let horizontalSpeed = 0;
    let verticalSpeed = 0;
    let anchor: TrackerSample | undefined;
    let evidenceYaw = defaultHeading;
    let filteredYaw = defaultHeading;
    let targetYaw = defaultHeading;
    let cursorTarget = defaultHeading;
    let cursorYaw = defaultHeading;
    let cursorPitchTarget = 0;
    let cursorPitch = 0;
    const yaw = new Spring(defaultHeading);
    const pitch = new Spring(elevation);
    const vertical = new Spring(0);
    let oppositePackets = 0;
    let turnSign = 1;
    let reversalSign = 0;
    let reversing = false;
    let turning = false;
    let falling = false;
    let recovering = false;
    let recoveryPackets = 0;
    let lead = 0;
    let dropLead = 0;
    let recenter = true;
    let jump = false;
    let captureNextView = true;

    const base = new Vector3();
    const offset = new Vector3();
    const right = new Vector3();
    const screenUp = new Vector3();
    const depth = new Vector3();
    const leadOffset = new Vector3();
    const target = new Vector3();
    const eye = new Vector3();
    const pose = { eye, target, zoom: 1 };

    const wantsCamera = () => chasing || Boolean(returnPending || flight);
    const stop = () => {
        chasing = false;
        returnPending = undefined;
        flight = undefined;
        captureNextView = true;
    };

    const captureView = (current: Pose) => {
        const heading = forward(current, defaultHeading);
        evidenceYaw = targetYaw = filteredYaw = cursorTarget = cursorYaw = heading;
        yaw.snap(heading);
        turnSign = 1;
        oppositePackets = reversalSign = 0;
        reversing = false;
        turning = false;
    };

    const acceptHeading = (heading: number, packetInterval: number) => {
        cursorTarget += wrap(heading - cursorTarget);
        const difference = wrap(heading - evidenceYaw);
        const confirming = Math.abs(difference) > degToRad(145);
        if (confirming) {
            if (++oppositePackets < 2) return;
            reversalSign = Math.abs(difference) >= degToRad(170) ? turnSign : Math.sign(difference);
            reversing = true;
        } else {
            oppositePackets = 0;
        }
        const error = wrap(heading - yaw.value);
        let next = yaw.value + error;
        if (reversalSign && Math.abs(error) >= degToRad(60) && Math.sign(error) !== reversalSign) {
            next += reversalSign * 2 * Math.PI;
        }
        if (Math.abs(difference) > degToRad(8) && !reversalSign) turnSign = Math.sign(difference);
        evidenceYaw = next;
        // The first opposite packet supplied evidence for an entire packet interval.
        // Release that evidence only on confirmation, with the spring's speed limit still in effect.
        if (confirming) filteredYaw = lerp(filteredYaw, evidenceYaw, blend(packetInterval, 0.22));
    };

    const leaveFall = () => {
        falling = false;
        recovering = true;
        recoveryPackets = 0;
        cursorPitchTarget = 0;
    };

    const layout = (frame: Frame, theta: number, phi: number, zoom: number, fullCenter: boolean, dt: number) => {
        offset.setFromSphericalCoords(radius, phi, theta);
        depth.copy(offset).normalize();
        right.crossVectors(up, depth).normalize();
        screenUp.crossVectors(depth, right);
        const pixelsPerUnit = frame.height * zoom / frame.frameHeight;
        const xLimit = (frame.width - frame.left) / (4 * pixelsPerUnit);
        const yLimit = (frame.height - frame.bottom) / (4 * pixelsPerUnit);
        leadOffset.set(Math.sin(yaw.value) * lead, 0, Math.cos(yaw.value) * lead);
        let panning = false;
        if (fullCenter || recenter) {
            base.copy(display);
            // Preserve the screen anchor while still keeping lead along the viewing ray.
            const depthLead = leadOffset.dot(depth);
            leadOffset.copy(depth).multiplyScalar(depthLead);
        } else {
            displacement.copy(display).sub(base).sub(leadOffset);
            const x = displacement.dot(right), y = displacement.dot(screenUp);
            const extraX = x - clamp(x, -xLimit, xLimit);
            const extraY = y - clamp(y, -yLimit, yLimit);
            const alpha = frame.reducedMotion || jump ? 1 : blend(dt, 0.10);
            base.addScaledVector(right, Math.abs(extraX) <= positionEpsilon ? extraX : extraX * alpha)
                .addScaledVector(screenUp, Math.abs(extraY) <= positionEpsilon ? extraY : extraY * alpha);
            panning = Math.abs(extraX) > positionEpsilon || Math.abs(extraY) > positionEpsilon;
        }
        recenter = false;

        target.copy(base).add(leadOffset);
        if (falling || recovering) target.y += vertical.value - display.y;
        target.addScaledVector(right, -frame.left / (2 * pixelsPerUnit))
            .addScaledVector(screenUp, -frame.bottom / (2 * pixelsPerUnit));
        return panning;
    };

    return {
        get position() { return sample ? display : undefined; },
        get destination() { return sample ? destination : undefined; },
        get ownsCamera() { return wantsCamera() && Boolean(sample); },
        setSample(next: TrackerSample | null, current: Pose) {
            if (!next) {
                const changed = Boolean(sample);
                sample = undefined;
                anchor = undefined;
                cursorPitchTarget = cursorPitch = 0;
                returnPending ??= flight?.reason ?? (chasing ? 'follow' : undefined);
                flight = undefined;
                previousTime = undefined;
                return changed ? 'reset' : false;
            }
            if (sample?.level === next.level &&
                (next.sequence <= sample.sequence || next.receivedAtMs <= sample.receivedAtMs)) return false;
            const prior = sample;
            const dt = prior ? (next.receivedAtMs - prior.receivedAtMs) / 1000 : 0;
            const [x, y, z] = next.position;
            const dx = prior ? x - prior.position[0] : 0;
            const dy = prior ? y - prior.position[1] : 0;
            const dz = prior ? z - prior.position[2] : 0;
            const horizontal = Math.hypot(dx, dz);
            sample = next;
            destination.copy(world(next.position));
            packetAge = 0;
            if (!prior || prior.level !== next.level || dt > 4 ||
                horizontal > Math.max(80, 45 * dt) || Math.abs(dy) > Math.max(120, 75 * dt)) {
                display.copy(destination);
                vertical.snap(display.y);
                pitch.snap(elevation);
                anchor = next;
                captureView(current);
                cursorPitchTarget = cursorPitch = 0;
                duration = speedHold = horizontalSpeed = verticalSpeed = lead = dropLead = recoveryPackets = 0;
                falling = recovering = false;
                recenter = true;
                jump = Boolean(prior);
                if (jump && flight) flight.target.copy(display);
                return 'reset';
            }

            from.copy(display);
            duration = clamp(0.75 * dt, 0.12, 0.8);
            speedHold = Math.max(duration, 1.25 * dt);
            horizontalSpeed = horizontal / dt;
            verticalSpeed = dy / dt;
            if (verticalSpeed <= -5 && -dy / Math.max(horizontal, 0.8) >= 1.5) {
                if (!falling) {
                    if (!recovering) vertical.snap(display.y);
                    evidenceYaw = targetYaw = filteredYaw = yaw.value;
                    cursorTarget = cursorYaw;
                    yaw.snap(yaw.value);
                    oppositePackets = reversalSign = 0;
                    reversing = false;
                    turning = false;
                }
                falling = true;
                recovering = false;
                recoveryPackets = 0;
            }
            if (falling) {
                if (verticalSpeed > -2) {
                    if (++recoveryPackets >= 2) leaveFall();
                } else recoveryPackets = 0;
                cursorPitchTarget = verticalSpeed <= -2
                    ? clamp(Math.atan2(dy * heightScale, Math.max(horizontal, 0.8)), -degToRad(68), -degToRad(25))
                    : 0;
                horizontalSpeed = 0;
                anchor = next;
                return 'sample';
            }

            const last = anchor ?? prior;
            const anchorX = x - last.position[0], anchorY = y - last.position[1], anchorZ = z - last.position[2];
            const distance = Math.hypot(anchorX, anchorZ);
            if (horizontal < 0.8 || horizontalSpeed < 0.5) horizontalSpeed = 0;
            if (distance >= 0.8) {
                anchor = next;
                const speed = distance * 1000 / (next.receivedAtMs - last.receivedAtMs);
                if (speed >= 0.5) {
                    horizontalSpeed = speed;
                    cursorPitchTarget = Math.abs(anchorY) >= 0.25
                        ? clamp(Math.atan2(anchorY * heightScale, distance), -degToRad(65), degToRad(65))
                        : 0;
                    // The injected projection preserves X and reflects the raw Z axis.
                    acceptHeading(Math.atan2(anchorX, -anchorZ), dt);
                    return 'sample';
                }
            }
            if (Math.abs(dy) >= 0.8 && Math.abs(verticalSpeed) >= 1.5) {
                anchor = next;
                cursorPitchTarget = clamp(Math.atan2(dy * heightScale, Math.max(horizontal, 3.5)), -degToRad(50), degToRad(50));
            } else {
                cursorPitchTarget = 0;
            }
            oppositePackets = 0;
            return 'sample';
        },
        land(clearance: number | undefined) {
            if (!falling || clearance === undefined || clearance > 1.5 || Math.abs(verticalSpeed) >= 2) return false;
            leaveFall();
            return true;
        },
        setView(next: TrackerView) {
            if (next.follow === view.follow && next.returnId === view.returnId &&
                next.centerOnPosition === view.centerOnPosition) return false;
            if (!next.follow && view.follow) {
                chasing = false;
                if (returnPending === 'follow') returnPending = undefined;
                if (flight?.reason === 'follow') flight = undefined;
            }
            if (next.returnId !== view.returnId) returnPending = 'explicit';
            else if (next.follow && !view.follow) returnPending ??= 'follow';
            if (next.centerOnPosition !== view.centerOnPosition && next.centerOnPosition) recenter = true;
            if (next.returnId !== view.returnId || next.follow !== view.follow) chasing = next.follow;
            view = next;
            return true;
        },
        detach() {
            if (!wantsCamera()) return false;
            stop();
            return true;
        },
        update(time: number, frame: Frame, current: Pose, canWrite = true) {
            const dt = previousTime === undefined ? 0 : clamp((time - previousTime) / 1000, 0, 0.1);
            previousTime = time;
            let animating = false;
            let result: Pose | undefined;
            let moving = false;
            if (sample) {
                packetAge += dt;
                if (frame.reducedMotion || packetAge >= duration) display.copy(destination);
                else display.copy(from).lerp(destination, ease(packetAge / duration));

                moving = packetAge < speedHold && (horizontalSpeed >= 0.5 || Math.abs(verticalSpeed) >= 0.5);
                const desiredCursorPitch = moving ? cursorPitchTarget : 0;
                const desiredLead = moving && !falling ? Math.min(6, 0.35 * horizontalSpeed) : 0;
                const desiredDrop = moving && falling ? Math.min(6, 0.25 * Math.abs(verticalSpeed)) * heightScale : 0;
                const targetPitch = falling ? fallingElevation : elevation;
                const ownsCamera = canWrite && wantsCamera();
                const zoom = trackerZoom(frame);
                if (!ownsCamera) captureNextView = true;
                else if (returnPending || captureNextView) {
                    const orbit = new Spherical().setFromVector3(current.eye.clone().sub(current.target));
                    // Preserve movement evidence gathered while the map had another camera owner.
                    flight = { orbit, target: current.target.clone(), zoom: current.zoom, elapsed: 0,
                        reason: returnPending ?? flight?.reason ?? 'follow' };
                    returnPending = undefined;
                    recenter = true;
                    captureNextView = false;
                }
                if (frame.reducedMotion) {
                    cursorYaw = cursorTarget;
                    cursorPitch = desiredCursorPitch;
                    pitch.snap(elevation);
                    vertical.snap(display.y);
                    lead = dropLead = 0;
                } else if (dt > 0) {
                    const steps = Math.ceil(dt * 60);
                    const step = dt / steps;
                    const visibleHeight = frame.frameHeight / zoom * (frame.height - frame.bottom) / frame.height;
                    for (let i = 0; i < steps; i++) {
                        if (!falling) {
                            filteredYaw = lerp(filteredYaw, evidenceYaw, blend(step, 0.22));
                            if (Math.abs(filteredYaw - evidenceYaw) < angleEpsilon) filteredYaw = evidenceYaw;
                            const error = Math.abs(filteredYaw - targetYaw);
                            if (error > degToRad(8)) turning = true;
                            if (turning) {
                                targetYaw = filteredYaw;
                                if (Math.abs(evidenceYaw - targetYaw) <= degToRad(4) &&
                                    Math.abs(yaw.value - evidenceYaw) <= degToRad(4)) {
                                    targetYaw = evidenceYaw;
                                    turning = false;
                                }
                            }
                            const remaining = targetYaw - yaw.value;
                            // Keep a confirmed reversal near the turn-rate limit a little longer. Taper
                            // the lead out before the final approach so the exact heading stays the endpoint.
                            const turnLead = reversing ? Math.sign(remaining) *
                                clamp((Math.abs(remaining) - degToRad(5)) * 0.5, 0, degToRad(4)) : 0;
                            yaw.step(targetYaw + turnLead, step, 0.40, maxTurnRate, angleEpsilon);
                            if (reversalSign && Math.abs(evidenceYaw - yaw.value) < degToRad(60)) reversalSign = 0;
                            if (reversing && Math.abs(remaining) <= degToRad(5)) reversing = false;
                            cursorYaw = lerp(cursorYaw, cursorTarget, blend(step, 0.12));
                            if (Math.abs(cursorYaw - cursorTarget) < angleEpsilon) cursorYaw = cursorTarget;
                        }
                        cursorPitch = lerp(cursorPitch, desiredCursorPitch, blend(step, 0.14));
                        if (Math.abs(cursorPitch - desiredCursorPitch) < angleEpsilon) cursorPitch = desiredCursorPitch;
                        lead = lerp(lead, desiredLead, blend(step, 0.20));
                        dropLead = lerp(dropLead, desiredDrop, blend(step, 0.16));
                        if (Math.abs(lead - desiredLead) < positionEpsilon) lead = desiredLead;
                        if (Math.abs(dropLead - desiredDrop) < positionEpsilon) dropLead = desiredDrop;
                        pitch.step(targetPitch, step, 0.50, Infinity, angleEpsilon);
                        const goal = display.y - dropLead;
                        const smoothTime = goal < vertical.value ? 0.22 : 0.45;
                        if (falling || recovering) {
                            vertical.step(goal, step,
                                Math.abs(goal - vertical.value) > visibleHeight * 0.15 ? smoothTime * 0.55 : smoothTime);
                        } else vertical.snap(display.y);
                    }
                }

                animating = !frame.reducedMotion && (!display.equals(destination) ||
                    cursorYaw !== cursorTarget || cursorPitch !== desiredCursorPitch || moving);
                if (ownsCamera) {
                    let theta = yaw.value + Math.PI;
                    let phi = Math.PI / 2 - pitch.value;
                    if (frame.reducedMotion) {
                        theta = flight?.orbit.theta ?? Math.atan2(current.eye.x - current.target.x, current.eye.z - current.target.z);
                        phi = Math.PI / 2 - elevation;
                    }
                    const fullCenter = Boolean(flight) || view.centerOnPosition;
                    const panning = layout(frame, theta, phi, zoom, fullCenter, dt);
                    pose.zoom = zoom;
                    if (flight && !frame.reducedMotion) {
                        flight.elapsed += dt;
                        const phase = clamp(flight.elapsed / 0.55, 0, 1);
                        const alpha = ease(phase);
                        const turn = wrap(theta - flight.orbit.theta);
                        offset.setFromSphericalCoords(lerp(flight.orbit.radius, radius, alpha),
                            lerp(flight.orbit.phi, phi, alpha), flight.orbit.theta + turn * alpha);
                        pose.zoom = lerp(flight.zoom, zoom, alpha);
                        if (!jump) target.lerp(flight.target, 1 - alpha);
                        if (phase === 1) flight = undefined;
                    } else flight = undefined;
                    eye.copy(target).add(offset);
                    result = pose;
                    jump = false;
                    animating ||= !frame.reducedMotion && (Boolean(flight) || panning ||
                        Math.abs(yaw.value - targetYaw) > angleEpsilon || Math.abs(yaw.velocity) > angleEpsilon ||
                        (!falling && Math.abs(evidenceYaw - targetYaw) > degToRad(8)) ||
                        pitch.value !== targetPitch || lead !== desiredLead || dropLead !== desiredDrop ||
                        ((falling || recovering) && vertical.value !== display.y - dropLead));
                }
                if (recovering && pitch.value === elevation && vertical.value === display.y) recovering = false;
            }
            if (!animating) previousTime = undefined;
            return { pose: result, position: sample ? display : undefined, heading: cursorYaw, pitch: cursorPitch, moving, animating };
        },
    };
}
