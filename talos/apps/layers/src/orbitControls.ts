import { MOUSE, type OrthographicCamera } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export function createOrbitControls(camera: OrthographicCamera, canvas: HTMLCanvasElement) {
    const controls = new OrbitControls(camera, canvas);
    controls.mouseButtons.MIDDLE = MOUSE.PAN;
    controls.mouseButtons.RIGHT = null;
    // Suppress browser autoscroll while the middle button pans this canvas.
    canvas.addEventListener('mousedown', (event) => {
        if (event.button === 1) event.preventDefault();
    });
    return controls;
}
