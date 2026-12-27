import { Vector3 } from 'three';

const defaultDirection = new Vector3(.73, .59, 1).normalize();
const directions: Readonly<Record<string, Vector3>> = {
    map01_lv003: new Vector3(.0241, .5, 1).normalize(),
    map02_lv002: new Vector3(.8814, .6245, 1).normalize(),
    map02_lv010: new Vector3(-.3829, .7359, 1).normalize(),
};

interface Composition {
    // Fractions of the viewport, in the direction the map moves on screen.
    offset?: readonly [number, number];
    // Maximum width and height of the fitted extent as viewport fractions.
    desktopFill?: readonly [number, number];
    // Values above 1 let peripheral terrain extend beyond the short edge.
    compactFill?: readonly [number, number];
    // Fit the playable terrain and portal anchors without the landmark silhouette.
    terrainOnly?: true;
    // Let peripheral terrain sit behind the HUD while keeping portal labels clear.
    allowTerrainUnderHud?: true;
}

const compositions: Readonly<Record<string, Composition>> = {
    map01_lv001: { offset: [-.0246, .012] },
    map01_lv002: { offset: [0, .045] },
    map01_lv003: { offset: [-.0214, .0654], desktopFill: [.739, .843] },
    map01_lv007: { offset: [-.003, .0735], allowTerrainUnderHud: true },
    map02_lv002: { offset: [.0229, .0917], desktopFill: [.892, .669], compactFill: [1.07, .90], terrainOnly: true },
    map02_lv004: { offset: [-.0291, .0700], desktopFill: [.841, .616], compactFill: [1.06, .92], terrainOnly: true },
    map02_lv006: { offset: [-.04, -.045] },
    map02_lv007: { offset: [-.035, .035] },
    map02_lv008: { offset: [-.015, -.045] },
    map02_lv009: { offset: [-.0238, -.0349] },
    map02_lv010: { offset: [.0109, .0410], desktopFill: [.792, .735], compactFill: [.96, .92], terrainOnly: true },
    // The central pillar towers above all playable floors. Keep the streets at their original scale.
    indie_dg016: { offset: [0, .075], terrainOnly: true },
};

export function defaultCameraDirection(level?: string) {
    return (level && directions[level]) || defaultDirection;
}

export function regionComposition(level: string) {
    return compositions[level];
}

export function regionCameraAxes(level: string) {
    const depth = defaultCameraDirection(level);
    const right = new Vector3(0, 1, 0).cross(depth).normalize();
    const down = right.clone().cross(depth);
    return { right, down, depth };
}

// Support planes bound every projected vertex. The cardinal axes keep the
// outer extents exact, and diagonals leave space for HUD in the corners.
export const framingNormals = Array.from({ length: 16 }, (_, i) => {
    const angle = i * Math.PI / 8;
    return { x: Math.cos(angle), y: Math.sin(angle) };
});
