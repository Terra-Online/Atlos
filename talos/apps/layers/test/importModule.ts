import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import type { TestContext } from 'node:test';
import ts from 'typescript';

let nextId = 0;

// Exercise browser modules in the Node test runner without creating WebGL contexts.
export async function importModule(t: TestContext, file: URL, stubs: Record<string, object> = {}) {
    const entry = new URL(file);
    const key = 'layersTestImports' + nextId++;
    entry.searchParams.set('test', key);
    Object.defineProperty(globalThis, key, { value: stubs, configurable: true });
    const hook = registerHooks({
        resolve(specifier, context, next) {
            if (context.parentURL !== entry.href || !Object.hasOwn(stubs, specifier)) return next(specifier, context);
            const value = `globalThis[${JSON.stringify(key)}][${JSON.stringify(specifier)}]`;
            const source = Object.keys(stubs[specifier]).map((name) => name === 'default'
                ? `export default ${value}.default;` : `export const ${name} = ${value}.${name};`).join('\n');
            return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
        },
        load(url, context, next) {
            if (url !== entry.href) return next(url, context);
            const source = 'import.meta.env = {};\n' + readFileSync(file, 'utf8');
            if (entry.pathname.endsWith('.tsx')) {
                const { outputText } = ts.transpileModule(source, {
                    fileName: entry.pathname,
                    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
                });
                return { format: 'module', source: outputText, shortCircuit: true };
            }
            return { format: entry.pathname.endsWith('.ts') ? 'module-typescript' : 'module', source, shortCircuit: true };
        },
    });
    t.after(() => {
        hook.deregister();
        Reflect.deleteProperty(globalThis, key);
    });
    return import(entry.href);
}

export function setGlobal(t: TestContext, name: string, value: unknown) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, name, original);
        else Reflect.deleteProperty(globalThis, name);
    });
}
