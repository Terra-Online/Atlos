import { MOUSE, TOUCH, type OrthographicCamera } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export function createOrbitControls(camera: OrthographicCamera, canvas: HTMLCanvasElement, motion: MediaQueryList) {
    const controls = new OrbitControls(camera, canvas);
    controls.mouseButtons = { LEFT: MOUSE.ROTATE, MIDDLE: MOUSE.PAN, RIGHT: null };
    controls.touches = { ONE: TOUCH.ROTATE, TWO: TOUCH.DOLLY_PAN };
    controls.screenSpacePanning = true;
    controls.zoomToCursor = true;
    controls.enableDamping = !motion.matches;
    controls.dampingFactor = 0.24;
    // Suppress browser autoscroll while the middle button pans this canvas.
    canvas.addEventListener('mousedown', (event) => {
        if (event.button === 1) event.preventDefault();
    });
    return controls;
}
