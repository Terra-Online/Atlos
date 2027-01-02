import { createServer, type Plugin } from 'vite';
import typegpu from 'unplugin-typegpu/vite';
import { record } from '../../../src/services/world/types.ts';

const isGenerator = (value: unknown): value is () => unknown => typeof value === 'function';

function generateSources(programs: unknown): Record<string, string> {
    if (!record(programs) || !Object.keys(programs).length)
        throw new Error('Missing World shader programs');
    return Object.fromEntries(Object.entries(programs).map(([name, generate]) => {
        if (!isGenerator(generate)) throw new Error('Invalid shader generator ' + name);
        const code: unknown = generate();
        if (typeof code !== 'string' || !code) throw new Error('Empty shader program ' + name);
        return [name, code];
    }));
}

// Several families use the same frame layout, material and lighting helpers.
// Retain each declaration once, reconstructing the exact source and line numbers.
function moduleSource(programs: Record<string, string>) {
    const sources = Object.entries(programs).map(([name, code]) => ({ name, parts: code.split('\n\n') }));
    // Keep related declarations inside the same compression window.
    // Index them only after sorting so the generated WGSL stays byte-identical.
    const blocks = [...new Set(sources.flatMap(({ parts }) => parts))].sort();
    const indices = new Map(blocks.map((block, index) => [block, index]));
    const entries = sources.map(({ name, parts }) => {
        const ids = parts.map((block) => indices.get(block));
        return JSON.stringify(name) + ': () => build(' + JSON.stringify(ids) + ')';
    });
    return `const blocks = ${JSON.stringify(blocks)};
        const build = ids => ids.map(i => blocks[i]).join('\\n\\n');
        export const programs = { ${entries.join(',')} };`;
}

// Use the same client transforms for the production bundle and shader tests.
// The compiler has no listener, watcher or dependency scan.
export async function resolvePrograms(root: string, mode: string, id: string) {
    const compiler = await createServer({
        root,
        configFile: false,
        envFile: false,
        mode,
        appType: 'custom',
        server: { middlewareMode: true, hmr: false, watch: null },
        optimizeDeps: { noDiscovery: true, include: [] },
        ssr: { noExternal: ['typegpu'] },
        plugins: [typegpu()],
    });
    try {
        return generateSources((await compiler.ssrLoadModule(id)).programs);
    } finally {
        await compiler.close();
    }
}

// Resolve only standalone programs with fixed bindings. WebGPU still builds
// device-specific pipelines and TypeGPU still handles dynamic layouts at runtime.
export function shaderPrograms(root: string, mode: string, programs: string): Plugin {
    return {
        name: 'world-shader-programs',
        apply: 'build',
        enforce: 'pre',
        async load(id) {
            if (id !== programs) return;
            return moduleSource(await resolvePrograms(root, mode, id));
        },
    };
}
