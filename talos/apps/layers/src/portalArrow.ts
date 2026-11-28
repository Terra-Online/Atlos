import type { Matrix4 } from 'three';
import { worldZDirection } from './floorMesh.ts';

export const portalArrowSize = { width: 48, height: 24 };
export const createPortalProjection = () => ({ matrix: [1, 0, 0, 1, 0, 0], height: portalArrowSize.height });

/** Project the arrow's horizontal world axes onto the camera plane, in CSS coordinates. */
export function projectPortalArrow(bearing: [number, number], view: Matrix4, out = createPortalProjection()) {
    // V2 manifests encode [-sin(angle), cos(angle)]. A zero game angle faces +X.
    const x = bearing[1], z = -bearing[0];
    const { elements } = view;
    const forwardZ = z * worldZDirection;
    const acrossZ = -x * worldZDirection;
    const forwardX = elements[0] * x + elements[8] * forwardZ;
    const forwardY = -(elements[1] * x + elements[9] * forwardZ);
    const acrossX = elements[0] * z + elements[8] * acrossZ;
    const acrossY = -(elements[1] * z + elements[9] * acrossZ);
    out.height = Math.max(portalArrowSize.height,
        portalArrowSize.width * Math.abs(forwardY) + portalArrowSize.height * Math.abs(acrossY));
    out.matrix[0] = forwardX;
    out.matrix[1] = forwardY;
    out.matrix[2] = acrossX;
    out.matrix[3] = acrossY;
    return out;
}
