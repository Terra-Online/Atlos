import { DataTexture, LinearFilter, SRGBColorSpace, Vector2, type Vector3, type WebGLProgramParametersWithUniforms } from 'three';
import type { Raster } from '@/services/heatmap/client';

export function createFloorHeatmap(origin: Vector3, levelId: string) {
    const texture = { value: null as DataTexture | null };
    const min = { value: new Vector2() };
    const size = { value: new Vector2() };
    const nativeOrigin = { value: new Vector2(origin.x, origin.z) };
    // Dijiang's native terrain uses (-locatorZ, locatorX). Other scenes
    // already use the locator frame, before Layers reflects Z for rendering.
    const nativeToLocator = levelId === 'base01_lv001' ? 'vec2(nativeXZ.y, -nativeXZ.x)' : 'nativeXZ';

    return {
        setRaster(raster: Raster | undefined) {
            texture.value?.dispose();
            texture.value = null;
            if (!raster) return;
            const map = new DataTexture(raster.pixels, raster.width, raster.height);
            map.colorSpace = SRGBColorSpace;
            map.minFilter = map.magFilter = LinearFilter;
            map.needsUpdate = true;
            texture.value = map;
            const [minX, minZ, maxX, maxZ] = raster.bounds;
            min.value.set(minX, minZ);
            size.value.set(maxX - minX, maxZ - minZ);
        },
        shade(shader: WebGLProgramParametersWithUniforms) {
            Object.assign(shader.uniforms, { heatmap: texture, heatmapMin: min, heatmapSize: size, heatmapNativeOrigin: nativeOrigin });
            shader.vertexShader = `
                uniform vec2 heatmapMin, heatmapSize, heatmapNativeOrigin;
                varying vec2 vHeatmap;
            ` + shader.vertexShader.replace('#include <begin_vertex>', `
                #include <begin_vertex>
                vec2 nativeXZ = vec2(position.x, -position.z) + heatmapNativeOrigin;
                vHeatmap = (${nativeToLocator} - heatmapMin) / heatmapSize;
            `);
            shader.fragmentShader = `
                uniform sampler2D heatmap;
                varying vec2 vHeatmap;
            ` + shader.fragmentShader.replace('#include <opaque_fragment>', `
                if (all(greaterThanEqual(vHeatmap, vec2(0.0))) && all(lessThan(vHeatmap, vec2(1.0)))) {
                    vec4 footprint = texture2D(heatmap, vHeatmap);
                    outgoingLight = mix(outgoingLight, footprint.rgb, footprint.a);
                }
                #include <opaque_fragment>
            `);
        },
        // The two coordinate projections need different Three program keys.
        key: levelId === 'base01_lv001' ? 'rotated-heatmap' : 'heatmap',
    };
}
