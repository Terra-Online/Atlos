// @vitest-environment node
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { resolvePrograms } from '../../vite/shader-programs';
import lines from '../route-lines.wgsl?raw';
import { Shader } from './shader';
import { fragmentKernel } from './kernel-shader';
import { reduceMips } from './readback';
import { packedWidth, unpack, type Rect } from './feedback-data';
import { dryLighting, waterLighting } from './lighting';
import { foldIrradiance } from './irradiance';

it('reads route occlusion depth without a comparison sampler on the WebGL2 path', () => {
    const linesShader = new Shader({ code: lines });
    const vertex = linesShader.stage('vertex', 'vs');
    const fragment = linesShader.stage('fragment', 'fs');
    expect(Object.values(vertex.textures)).toHaveLength(0);
    expect(Object.values(fragment.textures)).toEqual([{ texture: { group: 0, binding: 1 } }]);
    expect(fragment.code).toMatch(/^#version 300 es/);
    expect(fragment.code).toContain('texelFetch(');
    expect(fragment.code).not.toContain('sampler2DShadow');
});

it('translates the shipped weather, water and lighting programs within 16 texture units', async () => {
    const id = createRequire(import.meta.url).resolve('@atlos/world-viewer/shader-programs');
    const programs = await resolvePrograms(resolve(import.meta.dirname, '../../../..'), 'test', id);
    const snow = new Shader({ code: programs.snow });
    const vertex = snow.stage('vertex', 'vsSnow');
    const fragment = snow.stage('fragment', 'fsSnow');
    const texture = { group: 2, binding: 1 };
    expect(Object.values(vertex.textures)).toContainEqual({ texture, sampler: { group: 2, binding: 3 } });
    expect(Object.values(fragment.textures)).toContainEqual({ texture, sampler: { group: 2, binding: 2 } });
    expect(vertex.code).not.toContain('sampler2DShadow');
    expect(fragment.code).toContain('sampler2DShadow');
    expect(new Shader({ code: programs.splash }).stage('vertex', 'vsSplash').code).not.toContain('sampler2DShadow');

    for (const adapt of [(source: string) => source, foldIrradiance]) {
        const native = adapt(programs.lighting);
        const lighting = new Shader({ code: dryLighting(native) }, native);
        const water = new Shader({ code: adapt(waterLighting(programs.water, programs.compactWater)) });
        for (const entry of ['fsDeferredLighting', 'fsLightGrid']) {
            const dry = lighting.stage('fragment', entry);
            const { surface, shade } = dry.rain!();
            for (const stage of [dry, surface, shade, water.stage('fragment', 'fsWater')]) {
                const units = Object.keys(stage.textures).length + Number(!!stage.tables.length);
                expect(units, stage.entry).toBeLessThanOrEqual(16);
            }
        }
    }
}, 30_000);

it('preserves mixed integer/float storage and the four irradiance outputs across stacked slices', () => {
    const stage = new Shader({ code: `
        struct Cell { value: vec3f, flags: u32 }
        @group(0) @binding(1) var<storage, read> cells: array<Cell>;
        @group(0) @binding(2) var<storage, read> windows: array<u32>;
        @group(0) @binding(3) var outA: texture_storage_3d<rgba16float, write>;
        @group(0) @binding(4) var outB: texture_storage_3d<rgba8unorm, write>;
        @compute @workgroup_size(4, 4, 4) fn csIrradianceUpdate(@builtin(global_invocation_id) id: vec3u) {
            let cell = cells[windows[id.x]];
            textureStore(outA, id, vec4f(cell.value, f32(cell.flags)));
            textureStore(outB, id, vec4f(cell.value.x));
            textureStore(outB, id + vec3u(0, 64, 0), vec4f(cell.value.y));
            textureStore(outB, id + vec3u(0, 128, 0), vec4f(cell.value.z));
        }` }).stage('compute');
    expect(stage.tables.map(t => [t.group, t.binding]).sort()).toEqual([[0, 1], [0, 2]]);
    expect(Object.values(stage.uniforms)).toHaveLength(0);
    const { code, outputs } = fragmentKernel(stage, 1);
    expect(outputs.map(t => [t.group, t.binding])).toEqual([[0, 3], [0, 4], [0, 4], [0, 4]]);
    expect(code).toContain('uintBitsToFloat(');
    expect(code).toContain('gl_FragCoord');
    expect(code).not.toMatch(/std430|gl_GlobalInvocationID|imageStore|image3D/);
});

it('replaces mip feedback atomics with unsigned records and folds repeated samples per UV channel', () => {
    const stage = new Shader({ code: `
        @group(0) @binding(0) var feedback: texture_2d<u32>;
        @group(0) @binding(1) var<storage, read_write> seen: array<atomic<u32>>;
        @compute @workgroup_size(8, 8) fn csMipFeedbackReduce(@builtin(global_invocation_id) id: vec3u) {
            let packed = textureLoad(feedback, id.xy, 0).x;
            atomicMax(&seen[id.x], packed);
        }` }).stage('compute');
    const { code } = fragmentKernel(stage, 1);
    expect(code).toMatch(/\bout highp uint\b/);
    expect(code).toMatch(/recordBits\s*=\s*\w+\.x;/);
    expect(code).not.toMatch(/atomicMax|std430|gl_GlobalInvocationID/);
    const result = new Uint32Array(6);
    // Two material slots followed by the terrain bitset. Ignore a stale third slot.
    reduceMips(Uint32Array.of(0x830e0001, 0x86040001, 0x81020002, 1, 33, 0), result, 2);
    expect([...result]).toEqual([0, 0, 8, 7, 1, 1]);
});

it('decodes stacked feedback without losing flag bits, and rejects a damaged row', () => {
    // A 1261-pixel surface produces 631 records per half-resolution row.
    expect(packedWidth(631)).toBeLessThanOrEqual(1261);
    const rects: Rect[] = [[4, 1], [2, 1]];
    const layout = { offset: 8, stride: 48 };
    const pixels = new Uint8Array(104);
    // Bottom-up BGRA with a separate marker on either side of each row.
    pixels.set([
        165, 238, 17, 255, 3, 2, 1, 255, 6, 5, 132, 255, 9, 8, 7, 255, 255, 11, 10, 255,
        13, 12, 0, 255, 0, 0, 14, 255, 0, 0, 0, 255, 0, 0, 0, 255, 90, 17, 238, 255,
    ], layout.offset + layout.stride);
    pixels.set([
        165, 225, 30, 255, 0, 0, 7, 255, 4, 2, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 90, 30, 225, 255,
    ], layout.offset);
    const [mips, weights] = unpack(pixels, layout, false, rects);
    expect([...mips]).toEqual([0x84030201, 0x08070605, 0xff0b0a09, 0x0e0d0c00]);
    expect([...weights]).toEqual([7, 1026]);
    pixels[layout.offset + 20] ^= 1;
    expect(() => unpack(pixels, layout, false, rects)).toThrow();
});
