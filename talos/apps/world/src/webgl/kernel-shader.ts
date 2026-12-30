import type { Stage } from './shader.ts';

export interface Output {
    group: number;
    binding: number;
}

function kernelSource(code: string) {
    return code.replace(/layout\(local_size_x.*? in;/, '')
        .replaceAll(/^layout\(std430\) buffer .*$/gm, '')
        .replaceAll(/^layout\(.+\) writeonly uniform .*$/gm, '');
}

// For these two reductions only the merge needs atomics. Retain the original
// exposure curve and footprint coordinates, packing the two 11-bit weights
// alongside the histogram bin in a single integer attachment.
function reduction(code: string, histogram: boolean) {
    if (histogram) {
        code = code.replace(/shared uint localBins.*;/, '')
            .replace(/void main\(\) \{[\s\S]*?(?= {4}uint \w+ = _group_0_binding_1_cs\.stride;)/,
                'void main() {\n    uvec3 id = uvec3(gl_FragCoord.xy, 0.0);\n')
            .replace(/uint \w+ = atomicAdd\(localBins\[bin\], (.*)\);\s+uint \w+ = atomicAdd\(localBins\[next\], (.*)\);[\s\S]*/,
                'recordBits = (bin << 24u) | $1 | ($2 << 12u);\n    }\n}');
    } else code = code.replace(/uint packed_ = (\w+)\.x;[\s\S]*/, 'recordBits = $1.x;\n}');
    return code.replace('void main() {', 'layout(location=0) out highp uint recordBits;\nvoid main() {\n    recordBits = 0u;')
        .replace('gl_GlobalInvocationID', 'uvec3(gl_FragCoord.xy, 0.0)');
}

export function skinVertex(stage: Stage) {
    // One vertex invocation per bind-pose vertex. Separate transform feedback
    // streams keep the same quantized positions, normals and tangents.
    const fields = ['skinPosition.x', 'skinPosition.y', 'skinNormal', 'skinTangent'];
    let output = 0;
    const code = kernelSource(stage.code)
        .replace('void main() {', `flat out uvec2 skinPosition;
flat out uint skinNormal;
flat out uint skinTangent;
void main() {
    gl_Position = vec4(0.0);
    skinNormal = 0u;
    skinTangent = 0u;`)
        .replace('gl_GlobalInvocationID', 'uvec3(gl_VertexID, 0, 0)')
        .replaceAll(/_group_0_binding_3_cs\[.*?\] = /g, () => fields[output++] + ' = ');
    if (output !== fields.length) throw new Error('Unsupported skin vertex layout');
    return code;
}

// Storage-texture kernels have a single writer per output pixel. Use the
// fragment location as the invocation ID and render independent Z slices.
// Integration accumulates the column in order, writing several slices per draw.
export function fragmentKernel(stage: Stage, span: number) {
    const { entry } = stage;
    const source = kernelSource(stage.code);
    const outputs: Output[] = [];
    if (entry === 'csHistogram' || entry === 'csMipFeedbackReduce')
        return { code: reduction(source, entry === 'csHistogram'), outputs };
    const integrate = entry === 'csFroxelIntegrate';
    const inject = entry === 'csFroxelInject' && span > 1;
    const irradiance = entry === 'csIrradianceUpdate';
    // Keep both expressions intact. The GLSL preprocessor separates nested
    // constructor arguments correctly, including the depth-of-field kernels.
    const stores = /imageStore\(_group_(\d+)_binding_(\d+)_cs, ([^;]+)\);/g;
    let code = source.replaceAll(stores, (_, group: string, binding: string, args: string) => {
        const index = outputs.length;
        outputs.push({ group: Number(group), binding: Number(binding) });
        const value = `worldValue(${args})`;
        if (inject) return `mediumOut = ${value};`;
        if (!integrate) return `result${index} = ${value};`;
        return Array.from({ length: span }, (_, i) =>
            `if (s == worldSlice + ${i}u) result${i} = ${value};`).join('\n') +
            `\nif (s >= worldSlice + ${span - 1}u) break;`;
    });
    if (!outputs.length) throw new Error('Unsupported WebGL2 compute kernel ' + entry);
    const count = integrate || inject ? span : outputs.length;
    const declarations = Array.from({ length: count }, (_, i) =>
        `layout(location=${i}) out highp vec4 result${i};`).join('\n');
    code = code.replace('void main() {', `#define worldValue(coord, value) (value)
uniform highp uint worldSlice;
uniform highp ivec3 worldExtent;
uniform highp int worldHeight;
${declarations}
void main() {`)
        .replaceAll(/imageSize\(\w+\)/g, 'worldExtent')
        .replaceAll('gl_GlobalInvocationID', irradiance
            ? 'uvec3(int(gl_FragCoord.x), int(gl_FragCoord.y) % worldHeight, int(worldSlice) + int(gl_FragCoord.y) / worldHeight)'
            : 'uvec3(uvec2(gl_FragCoord.xy), worldSlice)');
    if (inject) {
        // Adjacent slices share the view ray and frame uniforms. Keep the
        // original per-slice lighting and history calculation independent.
        code = code.replace('void main() {', 'void worldInject(uint layer, out vec4 mediumOut) {')
            .replace('uvec3(uvec2(gl_FragCoord.xy), worldSlice)', 'uvec3(uvec2(gl_FragCoord.xy), layer)');
        const calls = Array.from({ length: span }, (_, i) => `worldInject(worldSlice + ${i}u, result${i});`);
        code += `\nvoid main() {\n${calls.join('\n')}\n}`;
    }
    return { code, outputs };
}
