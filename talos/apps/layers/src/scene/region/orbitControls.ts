import { MOUSE, Quaternion, Spherical, TOUCH, Vector3, type OrthographicCamera } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export function createOrbitControls(camera: OrthographicCamera, canvas: HTMLCanvasElement, motion: MediaQueryList) {
    const controls = new OrbitControls(camera, canvas);
    controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.PAN };
    controls.touches = { ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN };
    controls.screenSpacePanning = true;
    controls.minPolarAngle = .12;
    controls.maxPolarAngle = Math.PI * .49;
    controls.zoomToCursor = true;
    controls.enableDamping = !motion.matches;
    controls.dampingFactor = 0.24;
    const doc = canvas.ownerDocument;
    const view = doc.defaultView;
    const lifetime = new (view?.AbortController ?? AbortController)();
    const { signal } = lifetime;
    const capture = { capture: true, signal };
    const preventPanDefault = (event: MouseEvent) => {
        if (event.button === 1 || event.button === 2) event.preventDefault();
    };
    canvas.addEventListener('mousedown', preventPanDefault, { signal });
    canvas.addEventListener('auxclick', preventPanDefault, { signal });
    canvas.addEventListener('contextmenu', (event) => event.preventDefault(), { signal });

    let rightPointer: number | undefined;
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    const clearRightDrag = () => {
        clearTimeout(releaseTimer);
        releaseTimer = undefined;
        rightPointer = undefined;
    };
    const finishRightDrag = () => {
        if (rightPointer !== undefined && releaseTimer === undefined) {
            releaseTimer = setTimeout(clearRightDrag, 0);
        }
    };
    const releaseRightPointer = (event: PointerEvent) => {
        if (event.pointerId === rightPointer) finishRightDrag();
    };
    canvas.addEventListener('pointerdown', (event) => {
        preventPanDefault(event);
        if (event.button !== 2) return;
        clearRightDrag();
        rightPointer = event.pointerId;
    }, capture);
    doc.addEventListener('pointerup', releaseRightPointer, capture);
    doc.addEventListener('pointercancel', releaseRightPointer, capture);
    view?.addEventListener('blur', finishRightDrag, { signal });
    // Windows can target the menu outside the canvas after releasing the drag.
    doc.addEventListener('contextmenu', (event) => {
        if (rightPointer === undefined) return;
        event.preventDefault();
        if (releaseTimer !== undefined) clearRightDrag();
    }, capture);

    // A browser can lose capture without dispatching the pointerup OrbitControls expects.
    const clearPointers = () => {
        controls.disconnect();
        controls.connect(canvas);
    };
    const clearDamping = () => {
        // OrbitControls.update() applies these pending deltas before resetting them.
        const pending = controls as typeof controls & {
            _sphericalDelta: Spherical;
            _panOffset: Vector3;
            _scale: number;
            _performCursorZoom: boolean;
        };
        pending._sphericalDelta.set(0, 0, 0);
        pending._panOffset.set(0, 0, 0);
        pending._scale = 1;
        pending._performCursorZoom = false;
    };
    const dispose = controls.dispose.bind(controls);
    controls.dispose = () => {
        lifetime.abort();
        clearRightDrag();
        dispose();
    };
    return Object.assign(controls, { clearPointers, clearDamping });
}

const settleAngle = 1e-7;

export function createOrbitPivot(controls: OrbitControls<OrthographicCamera>, camera: OrthographicCamera) {
    const point = new Vector3();
    const localOffset = new Vector3();
    const orientation = new Quaternion();
    const shift = new Vector3();
    let pointer: number | undefined;
    let active = false;
    let rotated = false;
    let angle = 0;

    const pin = () => {
        if (!active) return;
        angle = orientation.equals(camera.quaternion) ? 0 : orientation.angleTo(camera.quaternion);
        if (!angle) return;
        orientation.copy(camera.quaternion);
        // Preserve the pivot's screen offset and depth while leaving the orbit radius unchanged.
        shift.copy(localOffset).applyQuaternion(orientation).negate().add(point).sub(controls.target);
        controls.target.add(shift);
        camera.position.add(shift);
        camera.updateMatrixWorld();
        rotated = true;
    };

    // Three dispatches change before caching the pose. Pin before both that cache and scene observers.
    controls.addEventListener('change', pin);
    const update = controls.update.bind(controls);
    controls.update = (deltaTime) => {
        let changed = update(deltaTime);
        if (!active) return changed;
        if (!changed) pin();
        if (angle > settleAngle) {
            // Three's change tolerance is larger than the angle needed to settle a zoomed-in pivot.
            if (!changed) controls.dispatchEvent({ type: 'change' });
            return true;
        }
        if (pointer !== undefined) return changed;
        if (controls.enableDamping) {
            // Consume the subpixel remainder so later renders cannot resume an unpinned rotation.
            controls.enableDamping = false;
            const finished = update(deltaTime);
            controls.enableDamping = true;
            if (!finished) pin();
            changed ||= finished;
        }
        active = false;
        return changed;
    };

    return {
        get isSettling() { return active && rotated && pointer === undefined; },
        start(id: number, pivot: Vector3) {
            pointer = id;
            active = true;
            rotated = false;
            angle = 0;
            point.copy(pivot);
            localOffset.copy(point).sub(controls.target).applyQuaternion(orientation.copy(camera.quaternion).invert());
            orientation.copy(camera.quaternion);
        },
        release(id: number) {
            if (pointer !== id) return;
            pointer = undefined;
            if (!rotated || !controls.enableDamping) active = false;
        },
        clear() {
            pointer = undefined;
            active = false;
        },
    };
}


export function createOrbitInterpolation() {
    const from = new Spherical(), to = new Spherical(), offset = new Vector3();
    return (eye: Vector3, target: Vector3, start: { eye: Vector3; target: Vector3 },
        end: { eye: Vector3; target: Vector3 }, progress: number) => {
        target.lerpVectors(start.target, end.target, progress);
        from.setFromVector3(offset.subVectors(start.eye, start.target));
        to.setFromVector3(offset.subVectors(end.eye, end.target));
        const turn = to.theta - from.theta;
        eye.setFromSphericalCoords(
            from.radius * (to.radius / from.radius) ** progress,
            from.phi + (to.phi - from.phi) * progress,
            from.theta + Math.atan2(Math.sin(turn), Math.cos(turn)) * progress,
        ).add(target);
    };
}
