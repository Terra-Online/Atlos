import * as THREE from 'three';

// The reference's fog texture supplies the horizontal density pattern. Integrate
// it through ellipsoidal bounds so it has depth when the dial camera turns.
export function buildValleyFog(bounds, texture, shared) {
    const group = new THREE.Group();
    const geometry = new THREE.BoxGeometry(2, 2, 2);
    const span = bounds.getSize(new THREE.Vector3());
    const inverse = new THREE.Matrix4();
    const volumes = [
        [.25, .62, .17, .12, .22],
        [.46, .42, .12, .18, .28],
        [.62, .63, .2, .13, .32],
        [.69, .31, .16, .1, .33],
        [.42, .78, .15, .11, .19],
    ];
    for (const [x, z, rx, rz, height] of volumes) {
        const material = new THREE.ShaderMaterial({
            uniforms: {
                viewDir: shared.uViewDir,
                time: shared.uTime,
                fogMask: { value: texture },
                worldToLocal: { value: new THREE.Matrix3() },
                phase: { value: x + z * 4 },
                color: { value: new THREE.Vector3(.33, .38, .43) },
            },
            vertexShader: `
                varying vec3 volumePosition;
                void main() {
                    volumePosition = position;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
                }
            `,
            fragmentShader: `
                varying vec3 volumePosition;
                uniform vec3 viewDir;
                uniform vec3 color;
                uniform mat3 worldToLocal;
                uniform float phase;
                uniform float time;
                uniform sampler2D fogMask;
                void main() {
                    vec3 ray = normalize(-worldToLocal * viewDir);
                    vec3 safeRay = sign(ray + vec3(0.00001)) * max(abs(ray), vec3(0.0001));
                    vec3 exitAt = max((vec3(-1.) - volumePosition) / safeRay,
                        (vec3(1.) - volumePosition) / safeRay);
                    float stride = max(0., min(exitAt.x, min(exitAt.y, exitAt.z))) / 8.;
                    float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
                    float density = 0.;
                    for (int step = 0; step < 8; ++step) {
                        vec3 p = volumePosition + ray * (float(step) + mix(.2, .8, jitter)) * stride;
                        float edge = 1. - smoothstep(.30, 1., dot(p, p));
                        vec2 uv = p.xz * .45 + .5 + vec2(time * .006 + phase, p.y * .12);
                        vec4 mask = texture2D(fogMask, fract(uv));
                        float pattern = mix(mask.a, dot(mask.rgb, vec3(.26, .48, .26)), .35);
                        density += edge * mix(.27, 1., pattern) * stride;
                    }
                    float alpha = 1. - exp(-density * .56);
                    gl_FragColor = vec4(color * alpha, alpha);
                }
            `,
            transparent: true,
            depthWrite: false,
            blending: THREE.CustomBlending,
            blendSrc: THREE.OneFactor,
            blendDst: THREE.OneMinusSrcAlphaFactor,
        });
        const volume = new THREE.Mesh(geometry, material);
        volume.name = 'ValleyFogVolume';
        volume.renderOrder = 9;
        volume.position.set(
            bounds.min.x + span.x * x,
            bounds.min.y + span.y * height,
            bounds.min.z + span.z * z,
        );
        volume.scale.set(span.x * rx, Math.max(1.5, span.y * .23), span.z * rz);
        const previousWorld = new THREE.Matrix4();
        volume.onBeforeRender = () => {
            if (previousWorld.equals(volume.matrixWorld)) return;
            previousWorld.copy(volume.matrixWorld);
            inverse.copy(volume.matrixWorld).invert();
            material.uniforms.worldToLocal.value.setFromMatrix4(inverse);
        };
        group.add(volume);
    }
    return group;
}
