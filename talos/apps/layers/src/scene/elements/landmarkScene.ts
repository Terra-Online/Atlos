import { createMaterialFade } from '../shared/materialFade.ts';
import { BufferAttribute, BufferGeometry, Group, Mesh, Vector3 } from 'three';
import { heightScale, indexedNormals, setMeshBounds, worldZDirection } from '../region/floorMesh.ts';
import { createLandmarkMaterial } from './landmarkMaterial.ts';
import type { Geometry, Landmark } from '../../model/region';

export function createLandmark(data: Landmark, framePosition: Vector3, lowestY: number) {
    const group = new Group();
    group.scale.z = worldZDirection;
    group.position.copy(framePosition);
    group.updateMatrix();
    group.matrixAutoUpdate = false;
    const material = createLandmarkMaterial(lowestY);
    const materials = [material];
    const geometries: BufferGeometry[] = [];
    const addMesh = ({ positions, indices }: Geometry, styles?: Landmark['styles']) => {
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new BufferAttribute(positions, 3));
        geometry.setIndex(new BufferAttribute(indices, 1));
        geometry.setAttribute('normal', new BufferAttribute(indexedNormals(positions, indices), 3));
        setMeshBounds(geometry, positions);
        geometries.push(geometry);
        if (styles?.length) {
            let end = 0;
            for (const style of styles) {
                if (end < style.start) geometry.addGroup(end, style.start - end, 0);
                geometry.addGroup(style.start, style.count, materials.length);
                materials.push(createLandmarkMaterial(lowestY, style));
                end = style.start + style.count;
            }
            if (end < indices.length) geometry.addGroup(end, indices.length - end, 0);
        }
        const mesh = new Mesh(geometry, styles?.length ? materials : material);
        group.add(mesh);
        return mesh;
    };
    if (data.base.indices.length) {
        const base = addMesh(data.base, data.styles);
        base.scale.y = heightScale;
        base.updateMatrix();
        base.matrixAutoUpdate = false;
    }
    const rotors = data.rotors.map((rotor) => {
        const mesh = addMesh(rotor);
        const [x, y, z] = rotor.pivot;
        const axis = new Vector3(...rotor.axis).normalize();
        // Vertical rotors stay aligned with the map's height scale along their axle.
        if (axis.x === 0 && axis.z === 0) mesh.scale.y = heightScale;
        mesh.position.set(x, y * heightScale, z);
        return { mesh, axis, speed: rotor.speed, motion: rotor.motion };
    });
    const fadeMaterials = createMaterialFade(materials);
    let opacity = 1;
    let elapsed = 0;
    let previous: number | undefined;

    return {
        group,
        fade(value: number) {
            opacity = value;
            fadeMaterials(value);
            for (const child of group.children) child.visible = value > 0;
        },
        hasClipping: geometries.length > 0,
        restart() {
            elapsed = 0;
            previous = undefined;
            for (const { mesh } of rotors) mesh.quaternion.identity();
        },
        update(time: number, playing: boolean) {
            if (!playing || !opacity || !group.visible || !rotors.length) {
                previous = undefined;
                return false;
            }
            if (previous !== undefined) elapsed += Math.max(0, Math.min(time - previous, 100)) / 1000;
            previous = time;
            // Rotate in source space before the map's Z reflection.
            for (const { mesh, axis, speed, motion } of rotors) {
                let angle = elapsed * speed % (Math.PI * 2);
                if (motion) {
                    const frame = elapsed * motion.frameRate % motion.angles.length;
                    const current = Math.floor(frame);
                    const start = motion.angles[current];
                    const next = motion.angles[(current + 1) % motion.angles.length];
                    const delta = next - start;
                    angle = start + Math.atan2(Math.sin(delta), Math.cos(delta)) * (frame - current);
                }
                mesh.quaternion.setFromAxisAngle(axis, angle);
            }
            return true;
        },
        dispose() {
            for (const geometry of geometries) geometry.dispose();
            for (const entry of materials) entry.dispose();
            group.clear();
        },
    };
}
