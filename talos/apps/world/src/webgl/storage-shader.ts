import type { GlslOutput, ResourceBinding } from 'naga-wasm';

export const rowTexels = 4096;

interface Field {
    type: string;
    name: string;
    offset: number;
    count: number;
}

// All read-only storage records used by World are aligned to 16 bytes.
// Interpret their bytes as uints, including float lanes carrying packed flags.
// Decoding those through a float texture can canonicalize NaN bit patterns.
function layout(code: string, record: string) {
    const body = new RegExp(`struct ${record} \\{([^}]*)\\}`).exec(code)?.[1];
    if (!body) throw new Error('Missing storage record ' + record);
    const fields: Field[] = [];
    let words = 0;
    for (const text of body.trim().split(';')) {
        if (!text.trim()) continue;
        const member = /^(\w+) (\w+)(?:\[(\d+)\])?$/.exec(text.trim());
        if (!member) throw new Error('Unknown storage field ' + text);
        const [, type, name, length] = member;
        const count = Number(length || 1);
        const width = type === 'uint' ? 1 : Number(/^[iu]?vec([234])$/.exec(type)?.[1]);
        if (!width) throw new Error('Unknown storage type ' + type);
        const align = width === 3 ? 4 : width;
        words = Math.ceil(words / align) * align;
        fields.push({ type, name, count, offset: words });
        words += width * count;
    }
    return { fields, stride: Math.ceil(words / 4) };
}

const read = (type: string, texel: string, offset = 0) => {
    const bits = `worldData(${texel})`;
    switch (type) {
        case 'uint': return bits + '.' + 'xyzw'[offset & 3];
        case 'uvec2': return bits + ((offset & 3) === 2 ? '.zw' : '.xy');
        case 'uvec4': return bits;
        case 'ivec4': return `ivec4(${bits})`;
        case 'vec3': return `uintBitsToFloat(${bits}.xyz)`;
        case 'vec4': return `uintBitsToFloat(${bits})`;
        default: throw new Error('Unsupported storage lane ' + type);
    }
};

function reader(code: string, name: string, type: string, columns?: string) {
    const load = 'load' + name;
    const word = type === 'uint';
    if (word || type === 'vec4' || type === 'ivec4' || type === 'uvec4') {
        const index = columns ? `(i * ${columns} + j)` : 'i';
        const value = word
            ? `worldData(${name} + (${index} >> 2))[${index} & 3]`
            : read(type, name + ' + ' + index);
        return `${type} ${load}(int i${columns ? ', int j' : ''}) { return ${value}; }`;
    }
    const { fields, stride } = layout(code, type);
    const args = fields.map(({ type, offset, count }) => {
        const get = (i: number) => read(type, 'base + ' + ((offset >> 2) + i), offset);
        return count === 1 ? get(0) : `${type}[${count}](${Array.from({ length: count }, (_, i) => get(i)).join(',')})`;
    });
    return `${type} ${load}(int i) { int base = ${name} + i * ${stride}; return ${type}(${args.join(',')}); }`;
}

// A material is 48 vec4s. Passing it by value through vertex helpers
// forces several mobile compilers to build the entire record even if only
// one flag or one UV transform is used. Instead pass its base texel and
// load members at their actual use, including dynamic array indices.
function materials(code: string, name: string, type: string) {
    const { fields, stride } = layout(code, type);
    const offsets = new Map(fields.map(f => [f.name, f.offset / 4]));
    if (fields.some(f => f.type !== 'vec4')) throw new Error('Unexpected material layout');
    const body = code.replaceAll(/^\w+ \w+\([^\n]*\) \{\n[^]*?^\}/gm, fn => {
        const locals = Array.from(fn.matchAll(/\bLookSchema (\w+)/g), m => m[1]);
        const direct = name + String.raw`\[([^\]]+)\]`;
        const reference = locals.length ? `(?:${direct}|(${locals.join('|')}))` : direct;
        const access = new RegExp(String.raw`\b${reference}\.(\w+)(?:\[([^\]]+)\])?`, 'g');
        return fn.replaceAll(access, (...args: string[]) => {
            const i = args[1];
            const base = i ? `${name} + int(${i}) * ${stride}` : args[2];
            const field = args[locals.length ? 3 : 2];
            const offset = offsets.get(field);
            if (offset === undefined) throw new Error('Unexpected material field ' + field);
            const subscript = args[locals.length ? 4 : 3];
            return read('vec4', `${base} + ${offset}${subscript ? ' + int(' + subscript + ')' : ''}`);
        }).replaceAll(/\bLookSchema /g, 'int ')
            .replaceAll(new RegExp(direct, 'g'), `(${name} + int($1) * ${stride})`);
    });
    return body;
}

export interface Table extends ResourceBinding {
    name: string;
}

// Naga has already resolved pointers, record accesses and stage reachability.
// Convert only its named read-only blocks. Uniforms keep their std140 layout.
export function lowerStorage(shader: GlslOutput) {
    const tables: Table[] = [];
    let code = shader.code;
    const block = /layout\(std430\) readonly buffer (\w+) \{ (\w+) (\w+)\[\](?:\[(\d+)\])?; \};/g;
    const declarations: string[] = [];
    for (const [text, blockName, type, name, columns] of code.matchAll(block)) {
        const binding = shader.reflection.uniforms[blockName];
        if (!binding) throw new Error('Unbound storage table ' + name);
        tables.push({ name, ...binding });
        delete shader.reflection.uniforms[blockName];
        declarations.push(`uniform highp int ${name};`);
        if (type === 'LookSchema') {
            code = materials(code.replace(text, ''), name, type);
            continue;
        }
        declarations.push(reader(code, name, type, columns));
        const index = /\[((?:[^[\]]|\[[^\]]+\])+)\]/.source;
        const access = new RegExp(name + index + (columns ? index : ''), 'g');
        code = code.replace(text, '').replace(access, columns ? `load${name}(int($1), int($2))` : `load${name}(int($1))`);
    }
    if (tables.length) {
        // The reader uses each stage's own struct definitions.
        const end = code.lastIndexOf('\n};\n') + 4;
        const helper = `
uniform highp usampler2D worldTables;
uvec4 worldData(int at) { return texelFetch(worldTables, ivec2(at & ${rowTexels - 1}, at >> ${Math.log2(rowTexels)}), 0); }
${declarations.join('\n')}
`;
        code = code.slice(0, end) + helper + code.slice(end);
    }
    return { code, tables, ...shader.reflection };
}
