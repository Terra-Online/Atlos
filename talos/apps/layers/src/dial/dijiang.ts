import type { BuiltScene, MaterialFactory } from './runtimeTypes';
import * as THREE from 'three';
import styles from '../styles/tokens.module.scss';

const { lerp, smoothstep } = THREE.MathUtils;

function linearRgb(color: string) {
    const channels = new THREE.Color(color).toArray();
    // Keep the hull's authored shader precision when sharing the region lights.
    return `vec3(${channels.map((channel) => channel.toFixed(4)).join(', ')})`;
}

export function mountDijiang(built: BuiltScene, materials: Record<string, unknown>, createMaterial: MaterialFactory, signal: AbortSignal) {
    const zoom = built.stats.byName.get('ZoomRoot')?.[0];
    const decorations = built.decorations;
    const decorOrigin = decorations?.getObjectByName('DijiangDecorOrigin');
    const info = decorations?.getObjectByName('SpaceshipInfo');
    if (!decorations || !zoom || !decorOrigin || !info || !built.hull) throw new Error('Incomplete Dijiang Diorama');

    const { vertices, normals, indices } = built.hull;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    let mat: THREE.ShaderMaterial;
    try {
        signal.throwIfAborted();
        mat = createMaterial('M_building', materials.M_building, { nativeRegion: true });
    } catch (error) {
        geometry.dispose();
        throw error;
    }
    mat.name = 'DijiangHullWhiteModel';
    mat.defines = {};
    mat.side = THREE.DoubleSide;
    mat.forceSinglePass = true;
    mat.depthWrite = false;
    const hover = mat.uniforms.uHover = { value: 0 };
    mat.vertexShader = `varying vec3 vP, vN;
        void main() {
            vP = position;
            vN = normal;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`;
    mat.fragmentShader = `varying vec3 vP, vN;
uniform mat3 uWorldNormalMat;
uniform vec3 uViewDir;
uniform vec2 uResolution;
uniform vec4 _MinimapBuildingTex_ST;
uniform sampler2D _MinimapBuildingTex;
uniform float uHover;

void main() {
    vec3 rawFace = cross(dFdx(vP), dFdy(vP));
    float faceLen = length(rawFace);
    float smoothLen = length(vN);
    vec3 fallbackN = faceLen > 1e-8 ? rawFace / faceLen : vec3(0.0, 1.0, 0.0);
    // Screen-space derivatives face the camera on both sides of the hull.
    vec3 smoothN = smoothLen > 1e-8 ? (vN / smoothLen) * (gl_FrontFacing ? 1.0 : -1.0) : fallbackN;
    vec3 faceN = faceLen > 1e-8 ? rawFace / faceLen : smoothN;
    float crease = 1.0 - smoothstep(0.80, 0.97, dot(smoothN, faceN));
    vec3 n = normalize(mix(smoothN, faceN, 0.35 + 0.65 * crease));

    // Linear RGB values of the region sky, ground, key and fill.
    vec3 hemi = mix(${linearRgb(styles.groundDay)}, ${linearRgb(styles.skyDay)}, 0.5 + 0.5 * n.y);
    vec3 irradiance = 0.94 * hemi
        + 2.36 * ${linearRgb(styles.keyDay)} * max(dot(n, normalize(vec3(-550., 670., 460.))), 0.0)
        + 0.43 * ${linearRgb(styles.regionFill)} * max(dot(n, normalize(vec3(450., 260., -540.))), 0.0);
    // The dial FXAA pass copies display values. Fit diffuse light into its headroom.
    vec3 shade = 0.84 * sqrt(irradiance / 3.14159265);
    float facing = clamp(dot(normalize(uWorldNormalMat * n), normalize(uViewDir)), 0.0, 1.0);
    vec2 lineUV = gl_FragCoord.xy / uResolution * _MinimapBuildingTex_ST.xy + _MinimapBuildingTex_ST.zw;
    shade += 0.035 * pow(1.0 - facing, 3.0) + 0.10 * texture2D(_MinimapBuildingTex, lineUV).r;
    shade = mix(shade, vec3(0.94, 0.955, 0.97), 0.20 * uHover);
    float alpha = gl_FrontFacing ? 0.62 : 0.12;
    gl_FragColor = vec4(shade * alpha, alpha);
}
`;

    const hull = new THREE.Mesh(geometry, mat);
    hull.name = 'DijiangHull';
    hull.rotation.y = THREE.MathUtils.degToRad(14);
    hull.renderOrder = 20;
    const root = new THREE.Group();
    root.name = 'DijiangDiorama';
    zoom.add(root);
    root.add(hull);
    const origin = root.getWorldPosition(new THREE.Vector3());
    const offset = root.worldToLocal(decorOrigin.getWorldPosition(new THREE.Vector3()));
    root.add(decorations);
    decorations.position.sub(offset);
    decorOrigin.removeFromParent();

    const bounds = new THREE.Box3().setFromObject(hull, true);
    // The label sits below the hull in the default view and orbits with the diorama.
    const labelWorld = new THREE.Vector3(origin.x, bounds.min.y - 24, origin.z);
    info.position.copy(info.parent!.worldToLocal(labelWorld.clone()));
    bounds.expandByPoint(labelWorld);
    const label = root.worldToLocal(labelWorld);
    decorations.traverseVisible((object) => {
        if (object instanceof THREE.Mesh && object.name.startsWith('DecoCross')) bounds.expandByObject(object);
    });

    const viewportOffset = (aspect: number) => .08 * (1 - smoothstep(aspect, .65, 1.15));
    let from = 0, current = 0, target = 0, started = 0;
    return {
        root, hull, viewportOffset,
        fitSize(aspect: number) {
            const extent = (axis: 'x' | 'y') => Math.max(origin[axis] - bounds.min[axis], bounds.max[axis] - origin[axis]);
            return Math.max(230, 1.18 * extent('x') / aspect, extent('y') / (.85 - 2 * viewportOffset(aspect)));
        },
        anchor: () => label.clone(),
        setHover(active: boolean, now: number) {
            from = current;
            target = Number(active);
            started = now;
        },
        updateHover(now: number) {
            if (current === target) return false;
            current = lerp(from, target, smoothstep(now - started, 0, 167));
            hover.value = current;
            return true;
        },
    };
}
