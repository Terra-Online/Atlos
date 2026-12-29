import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { compile } from 'sass';

const moduleUrl = new URL('../src/styles/tokens.module.scss', import.meta.url);
const talosSrc = new URL('../../../src/', import.meta.url);

let source: string | undefined;

// Node and the intercepted WebGL test pages load the same Sass exports as Vite.
export function styleTokensModule() {
    if (source !== undefined) return source;
    const { css } = compile(fileURLToPath(moduleUrl), {
        importers: [{
            findFileUrl: (url) => url.startsWith('@/') ? new URL(url.slice(2), talosSrc) : null,
        }],
    });
    const tokens: Record<string, string> = {};
    postcss.parse(css).walkRules(':export', (rule) => {
        rule.walkDecls(({ prop, value }) => { tokens[prop] = value; });
    });
    return source = 'export default ' + JSON.stringify(tokens) + ';';
}

registerHooks({
    load(url, context, next) {
        if (url !== moduleUrl.href) return next(url, context);
        return { format: 'module', source: styleTokensModule(), shortCircuit: true };
    },
});
