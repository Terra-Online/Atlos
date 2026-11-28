import { BufferAttribute, BufferGeometry, Group, Mesh, MeshStandardMaterial, Plane, Vector3 } from 'three';
import { heightScale, worldZDirection } from './floorMesh.ts';
import type { Geometry, Landmark } from './region';

export function createLandmark(data: Landmark, framePosition: Vector3, lowestY: number) {
    const group = new Group();
    group.scale.z = worldZDirection;
    group.position.copy(framePosition);
    group.updateMatrix();
    group.matrixAutoUpdate = false;
    const material = new MeshStandardMaterial({
        color: 0xffffff, roughness: 0.9, transparent: true, opacity: 0.48, depthWrite: false,
        clippingPlanes: [new Plane(new Vector3(0, 1, 0), -lowestY)],
    });
    const geometries: BufferGeometry[] = [];
    const addMesh = ({ positions, indices }: Geometry) => {
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new BufferAttribute(positions, 3));
        geometry.setIndex(new BufferAttribute(indices, 1));
        geometry.computeVertexNormals();
        geometry.computeBoundingSphere();
        geometries.push(geometry);
        const mesh = new Mesh(geometry, material);
        group.add(mesh);
        return mesh;
    };
    if (data.base.indices.length) {
        const base = addMesh(data.base);
        base.scale.y = heightScale;
        base.updateMatrix();
        base.matrixAutoUpdate = false;
    }
    const rotors = data.rotors.map((rotor) => {
        const mesh = addMesh(rotor);
        const [x, y, z] = rotor.pivot;
        // Elevate the wheel's axle with the map while keeping the rotor rigid.
        mesh.position.set(x, y * heightScale, z);
        return { mesh, axis: new Vector3(...rotor.axis).normalize(), speed: rotor.speed };
    });
    let elapsed = 0;
    let previous: number | undefined;

    return {
        group,
        hasClipping: geometries.length > 0,
        restart() {
            elapsed = 0;
            previous = undefined;
            for (const { mesh } of rotors) mesh.quaternion.identity();
        },
        update(time: number, playing: boolean) {
            if (!playing || !group.visible || !rotors.length) {
                previous = undefined;
                return false;
            }
            if (previous !== undefined) elapsed += Math.max(0, Math.min(time - previous, 100)) / 1000;
            previous = time;
            // Rotate in source space before the map's Z reflection.
            for (const { mesh, axis, speed } of rotors) {
                mesh.quaternion.setFromAxisAngle(axis, elapsed * speed % (Math.PI * 2));
            }
            return true;
        },
        dispose() {
            for (const geometry of geometries) geometry.dispose();
            material.dispose();
            group.clear();
        },
    };
}
