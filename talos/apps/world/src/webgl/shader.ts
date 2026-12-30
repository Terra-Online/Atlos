import { parseWgsl, validate, writeGlsl, type ShaderStage } from 'naga-wasm';
import { lowerStorage } from './storage-shader.ts';
import { cubeLayers, wetLighting } from './lighting.ts';

// WGSL distinguishes depth loads from depth comparisons. GLSL uses an
// ordinary non-comparison sampler for loads, which returns a four-vector.
function adaptInputs(source: string) {
    const depth = new Set<string>();
    const layers = new Map<string, number>();
    const inputs = source.replace(/(\w+): texture_depth_2d\b/g, (text, name: string) => {
        if (source.includes('textureSampleCompareLevel(' + name + ',')) return text;
        depth.add(name);
        return name + ': texture_2d<f32>';
    }).replace(/var (gbA|gbB|gbufferB|ga): texture_2d<f32>/g, (_, name: string) => {
        // Both 10:10:10:2 attachments are layers of one texture. This frees
        // the sixteenth fragment unit for read-only storage during lighting.
        layers.set(name, name.endsWith('B') ? 1 : 0);
        return 'var ' + name + ': texture_2d_array<f32>';
    });
    return inputs.replace(/textureLoad\((\w+), (.*?), 0\)/g, (text, name: string, position: string) => {
        if (depth.has(name)) return text + '.x';
        const layer = layers.get(name);
        if (layer === undefined) return text;
        return `textureLoad(${name === 'gbB' ? 'gbA' : name}, ${position}, ${layer}, 0)`;
    }).replace('textureGather(depth,', 'textureGather(0i, depth,')
        .replaceAll('current, gatherSampler,', 'current, linearSampler,')
        // The repeated ripple sampler can still sample the atlas with
        // clamp-to-edge addressing when the footprint stays inside the edge.
        .replace('rippleTexture, linearSampler, atlasUv, 0',
            'rippleTexture, repeatSampler, clamp(atlasUv, vec2f(0.5) / vec2f(textureDimensions(rippleTexture)), vec2f(1) - vec2f(0.5) / vec2f(textureDimensions(rippleTexture))), 0')
        // Parallax maps can have two distinct address modes in the same draw.
        .replace(/@group\(3\) @binding\(6\) var parallaxNoiseMap: texture_2d<f32>;/,
            '$&\n@group(3) @binding(106) var detailNoise: texture_2d<f32>;')
        .replaceAll('parallaxNoiseMap, parallaxSampler,', 'detailNoise, parallaxSampler,')
        // Snow tests visibility through a comparison sampler in the fragment
        // stage, but its vertex stage and rain splashes read raw surface height.
        .replace(/@group\(2\) @binding\(1\) var verticalOcclusion: [^;]+;/,
            '$&\n@group(2) @binding(101) var surfaceHeight: texture_2d<f32>;')
        .replaceAll('textureSampleLevel(verticalOcclusion, verticalOcclusionRaw, occUv, 0)',
            'textureSampleLevel(surfaceHeight, verticalOcclusionRaw, occUv, 0).x')
        // WebGL has no fragment atomics. Decals keep the projected CPU
        // footprint from mesh selection. The main pass reports exact UVs.
        .replace(/ {2}if \(\(steps > atomicLoad\(&mipSteps\[at\]\)\)\) \{\s+atomicMax\(&mipSteps\[at\], steps\);\s+\}/, '');
}

const gather = `
vec4 worldGather(highp sampler2D tex, vec2 uv, int lane) {
    ivec2 size = textureSize(tex, 0), hi = size - 1;
    ivec2 p = ivec2(floor(uv * vec2(size) - 0.5));
    ivec2 lo = clamp(p, ivec2(0), hi), up = clamp(p + 1, ivec2(0), hi);
    return vec4(texelFetch(tex, ivec2(lo.x, up.y), 0)[lane], texelFetch(tex, up, 0)[lane],
                texelFetch(tex, ivec2(up.x, lo.y), 0)[lane], texelFetch(tex, lo, 0)[lane]);
}
`;

const packed = `
int worldFirstBit(uint v) {
    return v == 0u ? -1 : int(floatBitsToUint(float(v & (0u - v))) >> 23u) - 127;
}
int worldCount(uint v) {
    v -= (v >> 1u) & 0x55555555u;
    v = (v & 0x33333333u) + ((v >> 2u) & 0x33333333u);
    return int((((v + (v >> 4u)) & 0x0f0f0f0fu) * 0x01010101u) >> 24u);
}
vec4 worldUnpack(uint v) {
    return vec4((uvec4(v) >> uvec4(0, 8, 16, 24)) & uvec4(255)) / 255.0;
}
vec4 worldUnpackSigned(uint v) {
    return max(vec4(ivec4(uvec4(v) << uvec4(24, 16, 8, 0)) >> ivec4(24)) / 127.0, vec4(-1));
}
uint worldPackSigned(vec4 v) {
    uvec4 b = uvec4(ivec4(round(clamp(v, -1.0, 1.0) * 127.0))) & uvec4(255);
    return b.x | (b.y << 8u) | (b.z << 16u) | (b.w << 24u);
}
`;

function es300(code: string) {
    let helpers = '';
    if (code.includes('textureGather(')) helpers += gather;
    if (/4x8\(|findLSB\(|bitCount\(/.test(code)) helpers += packed;
    return code.replace('#version 310 es', '#version 300 es')
        .replace('precision highp int;', 'precision highp int;\n' + helpers)
        .replaceAll(/layout\(location = \d+\) (?=[^\n;]*_vs2fs_location)/g, '')
        .replaceAll('textureGather(', 'worldGather(')
        .replaceAll('bitCount(', 'worldCount(')
        .replaceAll('findLSB(', 'worldFirstBit(')
        .replaceAll(/bitfieldExtract\((\w+), (\d+), 8\)/g, '(($1 >> $2u) & 255u)')
        .replaceAll('mix(steps, uvec2(0u), swatch)', 'steps * uvec2(not(swatch))')
        .replaceAll('unpackUnorm4x8(', 'worldUnpack(')
        .replaceAll('unpackSnorm4x8(', 'worldUnpackSigned(')
        .replaceAll('packSnorm4x8(', 'worldPackSigned(');
}

export type Stage = ReturnType<typeof lowerStorage> & { entry: string; rain?: () => { surface: Stage; shade: Stage } };

export class Shader {
    readonly #compiled = new Map<string, Stage>();
    readonly #source: string;
    readonly #rain?: string;
    #wet?: { surface: Shader; shade: Shader };

    constructor({ code }: GPUShaderModuleDescriptor, rain?: string) {
        this.#source = code;
        this.#rain = rain;
    }

    stage(kind: ShaderStage, name?: string): Stage {
        const entry = name ?? new RegExp(`@${kind}\\b[^{}]*?fn (\\w+)`).exec(this.#source)?.[1];
        if (!entry) throw new Error('Missing ' + kind + ' shader entry');
        const stored = this.#compiled.get(entry);
        if (stored) return stored;
        // Naga handles WGSL types, control flow, reachability and binding
        // reflection. Target ES 3.1 first to retain explicit storage blocks.
        const module = parseWgsl(adaptInputs(cubeLayers(this.#source)));
        try {
            const info = validate(module);
            try {
                const result = writeGlsl(module, info, { version: '310 es', stage: kind, entryPoint: entry });
                const stage: Stage = { ...lowerStorage(result), entry };
                const rain = this.#rain;
                if (rain && kind === 'fragment') stage.rain = () => {
                    if (!this.#wet) {
                        const { surface, shade } = wetLighting(rain);
                        this.#wet = { surface: new Shader({ code: surface }), shade: new Shader({ code: shade }) };
                    }
                    return { surface: this.#wet.surface.stage(kind, entry), shade: this.#wet.shade.stage(kind, entry) };
                };
                stage.code = es300(stage.code);
                for (const { texture } of Object.values(stage.textures)) {
                    if (texture?.group === 3 && texture.binding === 106) texture.binding = 6;
                    if (texture?.group === 2 && texture.binding === 101) texture.binding = 1;
                }
                this.#compiled.set(entry, stage);
                return stage;
            } finally {
                info.free();
            }
        } finally {
            module.free();
        }
    }
}
