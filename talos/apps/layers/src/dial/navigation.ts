export interface Pose {
    center: { x: number; y: number };
    size: number;
    maxSize: number;
    orbitPitch: number;
    orbitYaw: number;
}
interface State extends Pose { minSize: number; drag: boolean; rotate: boolean }
export type Listen = <K extends keyof WindowEventMap>(target: EventTarget, type: K,
    listener: (event: WindowEventMap[K]) => void, options?: AddEventListenerOptions) => void;
interface NavigationOptions {
    listen: Listen;
    limit: (pose: Pose) => void;
    requestRender: () => void;
    neutralizeParallax: () => void;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function gestureFor({ pointerType, button, shiftKey, ctrlKey, metaKey }: PointerEvent) {
    if (pointerType === 'touch') return 'rotate';
    if (button === 1 || button === 2 || (button === 0 && (shiftKey || ctrlKey || metaKey))) return 'pan';
    return button === 0 ? 'rotate' : undefined;
}

function zoomAt(target: Pose, from: Pose, size: number, x: number, y: number, { left, top, width, height }: DOMRect) {
    // Orthographic size is the half-height. A point's camera-local X/Y
    // offsets scale with size, regardless of the camera's orientation.
    const scale = 2 * (from.size - size) / height;
    target.center.x = from.center.x + (x - left - width / 2) * scale;
    target.center.y = from.center.y - (y - top - height / 2) * scale;
    target.size = size;
}

function pan(target: Pose, dx: number, dy: number, height: number) {
    const scale = 2 * target.size / height;
    target.center.x -= dx * scale;
    target.center.y += dy * scale;
}

export function bindNavigation(canvas: HTMLCanvasElement, state: State, { listen, limit, requestRender, neutralizeParallax }: NavigationOptions) {
    const doc = canvas.ownerDocument;
    const view = doc.defaultView!;
    const motion = view.matchMedia('(prefers-reduced-motion: reduce)');
    const pointers = new Map<number, { x: number; y: number }>();
    let goal: Pose | undefined, mouseGesture: ReturnType<typeof gestureFor>, touchGesture = false;
    let wheelAnchor: { from: Pose; x: number; y: number; rect: DOMRect } | undefined;
    let rightPointer: number | undefined, releaseTimer: ReturnType<typeof setTimeout> | undefined;

    function snapshot() {
        return {
            center: { x: state.center.x, y: state.center.y },
            size: state.size, maxSize: state.maxSize,
            orbitPitch: state.orbitPitch, orbitYaw: state.orbitYaw,
        };
    }

    function queue(next: Pose) {
        limit(next);
        goal = next;
        requestRender();
    }

    function cancel() {
        goal = undefined;
        wheelAnchor = undefined;
    }

    function updateGesture() {
        const count = pointers.size;
        state.rotate = count === 1 && (touchGesture || mouseGesture === 'rotate');
        state.drag = touchGesture ? count > 1 : count === 1 && mouseGesture === 'pan';
        canvas.style.cursor = state.drag || state.rotate ? 'grabbing' : '';
    }

    function clearRightDrag() {
        clearTimeout(releaseTimer);
        releaseTimer = undefined;
        rightPointer = undefined;
    }

    function finishRightDrag() {
        if (rightPointer !== undefined && releaseTimer === undefined) {
            releaseTimer = setTimeout(clearRightDrag, 0);
        }
    }

    function preventPanDefault(event: MouseEvent) {
        if (event.button === 1 || event.button === 2) event.preventDefault();
    }

    listen(canvas, 'mousedown', preventPanDefault);
    listen(canvas, 'auxclick', preventPanDefault);
    listen(canvas, 'contextmenu', (event) => event.preventDefault());
    // Windows can target the menu outside the canvas after releasing the drag.
    listen(doc, 'contextmenu', (event) => {
        if (rightPointer === undefined) return;
        event.preventDefault();
        if (releaseTimer !== undefined) clearRightDrag();
    }, { capture: true });
    listen(canvas, 'pointerdown', (event) => {
        const gesture = gestureFor(event);
        const touch = event.pointerType === 'touch';
        if (!gesture || (pointers.size && (!touch || !touchGesture))) {
            preventPanDefault(event);
            return;
        }
        if (!pointers.size) {
            if (wheelAnchor) cancel();
            touchGesture = touch;
            mouseGesture = gesture;
        }
        if (event.button === 2) {
            clearRightDrag();
            rightPointer = event.pointerId;
        }
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        updateGesture();
        canvas.setPointerCapture(event.pointerId);
        event.preventDefault();
    });

    listen(canvas, 'pointermove', (event) => {
        const previous = pointers.get(event.pointerId);
        if (!previous) return;
        const x = event.clientX, y = event.clientY;
        const dx = x - previous.x, dy = y - previous.y;
        if (!dx && !dy) return;
        const rect = canvas.getBoundingClientRect();
        const next = goal ?? snapshot();
        if (rect.height && state.rotate) {
            neutralizeParallax();
            // MapParallax negates the Euler angles, matching OrbitControls'
            // negative azimuth and polar deltas for rightward/downward drags.
            // Leave headroom for the authored tilt and passive parallax.
            next.orbitYaw = clamp(next.orbitYaw + dx * 0.35, -50, 50);
            next.orbitPitch = clamp(next.orbitPitch + dy * 0.25, -28, 28);
            queue(next);
        } else if (rect.height && state.drag && !touchGesture) {
            pan(next, dx, dy, rect.height);
            queue(next);
        } else if (rect.height && touchGesture && pointers.size === 2) {
            const [a, b] = pointers.values();
            const other = previous === a ? b : a;
            const before = Math.hypot(previous.x - other.x, previous.y - other.y);
            const after = Math.hypot(x - other.x, y - other.y);
            if (before > 0 && after > 0) {
                const size = clamp(next.size * before / after, state.minSize, state.maxSize);
                zoomAt(next, next, size, (previous.x + other.x) / 2, (previous.y + other.y) / 2, rect);
            }
            pan(next, dx / 2, dy / 2, rect.height);
            queue(next);
        }
        previous.x = x;
        previous.y = y;
    });

    function endPointer(event: PointerEvent) {
        if (event.pointerId === rightPointer) finishRightDrag();
        if (pointers.delete(event.pointerId)) updateGesture();
    }
    listen(doc, 'pointerup', endPointer, { capture: true });
    listen(doc, 'pointercancel', endPointer, { capture: true });
    listen(canvas, 'lostpointercapture', endPointer);
    listen(view, 'blur', () => {
        finishRightDrag();
        const ids = [...pointers.keys()];
        pointers.clear();
        updateGesture();
        for (const id of ids) {
            if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
        }
    });

    listen(canvas, 'wheel', (event) => {
        if (pointers.size) return;
        event.preventDefault();
        const rect = canvas.getBoundingClientRect();
        if (!rect.height) return;
        const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1);
        const next = wheelAnchor && goal ? goal : snapshot();
        const size = clamp(next.size * Math.pow(.88, -clamp(delta, -300, 300) / 100),
            state.minSize, state.maxSize);
        if (size === next.size) return;
        // Re-anchor against the visible pose when a new event moves the cursor.
        const from = snapshot();
        const x = event.clientX, y = event.clientY;
        zoomAt(next, from, size, x, y, rect);
        wheelAnchor = { from, x, y, rect };
        queue(next);
    }, { passive: false });

    return {
        update(dt: number) {
            if (!goal) return false;
            const settled = Math.abs(goal.size - state.size) < .02 &&
                Math.hypot(goal.center.x - state.center.x, goal.center.y - state.center.y) < .02 &&
                Math.abs(goal.orbitPitch - state.orbitPitch) < .01 &&
                Math.abs(goal.orbitYaw - state.orbitYaw) < .01;
            // Match the shared OrbitControls damping factor at 60 Hz.
            const step = motion.matches || settled ? 1 : 1 - (1 - .24) ** (dt * 60);
            const advance = (value: number, target: number) => step === 1 ? target : value + (target - value) * step;
            const size = advance(state.size, goal.size);
            if (wheelAnchor) {
                const { from, x, y, rect } = wheelAnchor;
                zoomAt(state, from, size, x, y, rect);
                limit(state);
            } else {
                state.center.x = advance(state.center.x, goal.center.x);
                state.center.y = advance(state.center.y, goal.center.y);
                state.size = size;
            }
            state.orbitPitch = advance(state.orbitPitch, goal.orbitPitch);
            state.orbitYaw = advance(state.orbitYaw, goal.orbitYaw);
            if (step === 1) cancel();
            return true;
        },
        isSettled: () => !goal,
        isSingleOrbit: (id: number) => state.rotate && pointers.has(id),
        get wheelZooming() { return !!wheelAnchor; },
        cancel,
    };
}
