import { BufferGeometry, Color, Float32BufferAttribute, Frustum, Group, Matrix4, Points, ShaderMaterial,
    type OrthographicCamera, type Vector3 } from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { GamePoint } from '@/data/marker/behavior';
import { behaviorFlow, behaviorHighlightRatio, behaviorRevealProgress, behaviorTimelineScale,
    type BehaviorColorRole } from '@/services/map/behaviorScene';
import type { Node, Route, SpatialScene } from './behaviorScene';
import styles from '../../styles/tokens.module.scss';

const colors: Partial<Record<BehaviorColorRole, string>> = {
    aurylene: styles.auryleneRouteColor,
    butterfly: styles.butterflyRouteColor,
    relation: styles.behaviorRelationColor,
};

function createRoute(route: Route, positions: number[], color: string) {
    const material = new LineMaterial({
        color, ...(route.dash && { dashed: true, dashSize: route.dash[0], gapSize: route.dash[1] }),
        linewidth: route.weight, opacity: route.opacity, transparent: true, depthWrite: false,
    });
    const object = new LineSegments2(new LineSegmentsGeometry().setPositions(positions), material);
    object.computeLineDistances();
    const ends = object.geometry.getAttribute('instanceDistanceEnd');
    const length = ends.getX(ends.count - 1);
    const uniforms = {
        routeLength: { value: length },
        revealedDistance: { value: length },
        flowPhase: { value: 0 },
        highlightRatio: { value: 0 },
        highlightColor: { value: new Color(styles.auryleneFlowColor) },
    };
    Object.assign(material.uniforms, uniforms);
    // Use Three's screen-space wide lines and depth test. Reveal and flow use
    // the same arc-length coordinate, independent of the line's dash phase.
    material.vertexShader = `
        #ifndef USE_DASH
            attribute float instanceDistanceStart;
            attribute float instanceDistanceEnd;
        #endif
        varying float routeDistance;
    ` + material.vertexShader.replace('void main() {', `void main() {
        routeDistance = position.y < 0.5 ? instanceDistanceStart : instanceDistanceEnd;
    `);
    material.fragmentShader = `
        varying float routeDistance;
        uniform float routeLength;
        uniform float revealedDistance;
        uniform float flowPhase;
        uniform float highlightRatio;
        uniform vec3 highlightColor;
    ` + material.fragmentShader.replace('#include <clipping_planes_fragment>', `
        #include <clipping_planes_fragment>
        if (routeDistance > revealedDistance) discard;
        if (highlightRatio > 0.0) {
            float distanceFromCenter = abs(fract(routeDistance / routeLength - flowPhase + 0.5) - 0.5);
            float intensity = 1.0 - smoothstep(
                ${behaviorFlow.core} * highlightRatio, ${behaviorFlow.core + behaviorFlow.shoulder} * highlightRatio,
                distanceFromCenter
            );
            diffuseColor.rgb = mix(diffuseColor.rgb, highlightColor, intensity);
        }
    `);
    object.renderOrder = 4;
    return { object, uniforms, route };
}

function createNodes(style: Node, positions: number[], color: string, depthBias: number) {
    const geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(positions, 3));
    const material = new ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
            color: { value: new Color(color) },
            opacity: { value: 1 },
            radius: { value: style.radius },
            weight: { value: style.weight },
            fill: { value: style.fillOpacity },
            ratio: { value: 1 },
            diameter: { value: 2 * (style.radius + style.weight / 2 + 1) },
            depthBias: { value: depthBias },
        },
        vertexShader: `
            uniform float diameter, ratio, depthBias;
            void main() {
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                gl_Position.z -= depthBias * gl_Position.w;
                gl_PointSize = diameter * ratio;
            }
        `,
        fragmentShader: `
            uniform vec3 color;
            uniform float radius, weight, fill, diameter, ratio, opacity;
            void main() {
                float distanceFromCenter = length(gl_PointCoord - vec2(0.5)) * diameter;
                float aa = 0.5 / ratio;
                float outer = radius + weight * 0.5;
                float inner = radius - weight * 0.5;
                float alpha = (1.0 - smoothstep(outer - aa, outer + aa, distanceFromCenter)) *
                    mix(fill, 1.0, smoothstep(inner - aa, inner + aa, distanceFromCenter));
                if (alpha <= 0.0) discard;
                gl_FragColor = vec4(color, alpha * opacity);
                #include <colorspace_fragment>
            }
        `,
    });
    const object = new Points(geometry, material);
    object.renderOrder = 5;
    return object;
}

export function createBehaviorLayer(world: (point: GamePoint) => Vector3, depthBias: number) {
    const group = new Group();
    const routes: ReturnType<typeof createRoute>[] = [];
    const nodes: ReturnType<typeof createNodes>[] = [];
    const frustum = new Frustum();
    const projection = new Matrix4();
    let opacity = 1, pixelRatio = 1, rem = 16;
    let startedAt: number | undefined, previousFrame: number | undefined;
    let scale = 1, duration = 0, elapsed = 0;

    function clear() {
        for (const object of [...routes.map(({ object }) => object), ...nodes]) {
            object.geometry.dispose();
            object.material.dispose();
        }
        group.clear();
        routes.length = nodes.length = 0;
    }

    return {
        group,
        dispose: clear,
        resize(ratio: number, rootFontSize: number) {
            pixelRatio = ratio;
            rem = rootFontSize;
            for (const point of nodes) point.material.uniforms.ratio.value = ratio;
        },
        fade(value: number) {
            opacity = value;
            group.visible = value > 0;
            for (const { object, route } of routes) object.material.opacity = value * route.opacity;
            for (const point of nodes) point.material.uniforms.opacity.value = value;
        },
        set(scene?: SpatialScene, animate = false) {
            if (!scene?.lines.length && !scene?.circles.length && !group.children.length) return false;
            clear();
            if (!scene) return true;
            scale = behaviorTimelineScale(scene.timelineDuration);
            duration = animate ? scene.timelineDuration : 0;
            startedAt = previousFrame = undefined;
            elapsed = 0;
            for (const route of scene.lines) {
                const color = colors[route.colorRole];
                if (!color) continue;
                const points = route.points.map(world);
                const positions: number[] = [];
                for (let i = 1; i < points.length; i++) {
                    if (!points[i - 1].equals(points[i])) positions.push(...points[i - 1], ...points[i]);
                }
                if (!positions.length) continue;
                const line = createRoute(route, positions, color);
                line.object.material.opacity *= opacity;
                routes.push(line);
                group.add(line.object);
            }
            const groups = new Map<string, { style: Node; positions: number[] }>();
            for (const circle of scene.circles) {
                const key = [circle.colorRole, circle.radius, circle.weight, circle.fillOpacity].join('/');
                const entry = groups.get(key) ?? { style: circle, positions: [] };
                entry.positions.push(...world(circle.point));
                groups.set(key, entry);
            }
            for (const { style, positions } of groups.values()) {
                const color = colors[style.colorRole];
                if (!color) continue;
                const object = createNodes(style, positions, color, depthBias);
                object.material.uniforms.ratio.value = pixelRatio;
                object.material.uniforms.opacity.value = opacity;
                nodes.push(object);
                group.add(object);
            }
            return true;
        },
        update(time: number, motion: boolean, pixelsPerUnit: number, camera: OrthographicCamera) {
            if (!routes.length || !group.visible) return false;
            startedAt ??= time;
            if (motion && duration) {
                // Shader compilation or a stalled frame must not skip an entire branch reveal.
                const delta = Math.max(0, time - (previousFrame ?? time));
                elapsed = Math.min(duration, elapsed + Math.min(delta, 100) / scale);
            } else elapsed = duration;
            previousFrame = time;
            const playhead = elapsed < duration ? elapsed : Infinity;
            const age = Math.max(0, time - startedAt);
            const phase = (age / behaviorFlow.cycle) % 1;
            let flowing = false;
            for (const { route, object, uniforms } of routes) {
                const progress = behaviorRevealProgress(playhead, route.delay, route.duration);
                const length = uniforms.routeLength.value;
                object.visible = progress > 0;
                object.material.dashScale = pixelsPerUnit;
                uniforms.revealedDistance.value = progress * length;
                uniforms.flowPhase.value = phase;
                const flow = motion && route.flow && object.visible;
                uniforms.highlightRatio.value = flow ? behaviorHighlightRatio(length * pixelsPerUnit, rem) : 0;
                const marching = motion && route.colorRole === 'butterfly' && route.dash;
                if (route.dash) object.material.dashOffset = marching ? -(age % 900) / 900 * (route.dash[0] + route.dash[1]) : 0;
                flowing ||= Boolean(flow || marching);
            }
            if (elapsed < duration) return true;
            if (!flowing) return false;
            // A selected trajectory can be panned off-screen without keeping
            // the regional renderer awake. A camera invalidation resumes it.
            camera.updateMatrixWorld();
            frustum.setFromProjectionMatrix(projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
            return routes.some(({ route, object }) => (route.flow || (route.colorRole === 'butterfly' && route.dash)) &&
                object.visible && frustum.intersectsObject(object));
        },
    };
}
