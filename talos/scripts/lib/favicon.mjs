import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const links = [
    { rel: 'icon', type: 'image/svg+xml', file: 'favicon.svg' },
    { rel: 'icon', type: 'image/x-icon', file: 'favicon.ico' },
    { rel: 'apple-touch-icon', file: 'apple-touch-icon.png', type: 'image/png' },
];

/** @returns {import('vite').Plugin} */
export function faviconPlugin() {
    const files = new Map(links.flatMap(({ file, type }) => [file, file.replace('.', '_dark.')].map((name) =>
        [name, { type, source: readFileSync(new URL('../../public/' + name, import.meta.url)) }],
    )));
    // Sub-app assets can be cached as immutable. Revise the URL for both themes together.
    const hash = createHash('sha256');
    for (const { source } of files.values()) hash.update(source);
    const dest = 'assets/site-icons/' + hash.digest('hex').slice(0, 12);
    let base;
    return {
        name: 'atlos-favicon',
        configResolved(config) { base = config.base; },
        transformIndexHtml() {
            return links.map(({ file, rel, type }) => ({
                tag: 'link',
                attrs: { rel, ...(rel === 'icon' && { type }), href: base + dest + '/' + file },
                injectTo: 'head',
            }));
        },
        configureServer(server) {
            const prefix = server.config.base + dest + '/';
            server.middlewares.use((request, response, next) => {
                const pathname = request.url?.split('?')[0];
                const icon = pathname?.startsWith(prefix) && files.get(pathname.slice(prefix.length));
                if (!icon) return next();
                response.setHeader('content-type', icon.type);
                response.end(icon.source);
            });
        },
        generateBundle() {
            for (const [name, { source }] of files) {
                this.emitFile({ type: 'asset', fileName: dest + '/' + name, source });
            }
        },
    };
}
