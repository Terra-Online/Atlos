import { fileURLToPath } from 'node:url';
import { joinCdnPath } from '../release-channel.js';

const renderer = fileURLToPath(new URL('../../src/pages/map/planar.ts', import.meta.url)).replaceAll('\\', '/');

/**
 * @param {string} base
 * @param {string} [siteUrl] Canonical origin for the main site's eager planar entry.
 * @returns {import('vite').Plugin}
 */
export function planarAssetsPlugin(base, siteUrl) {
    return {
        name: 'planar-assets',
        apply: 'build',
        transformIndexHtml: {
            order: 'post',
            handler(_html, { bundle }) {
                const planar = Object.values(bundle).find((file) =>
                    file.type === 'chunk' && Object.hasOwn(file.modules, renderer));
                if (!planar || planar.isEntry) return;
                const urls = [planar.fileName, ...planar.viteMetadata.importedCss].map((file) => joinCdnPath(base, file));
                // Inert metadata also serves same-document switches from either app entry.
                const metadata = { tag: 'meta', attrs: { name: 'atlos-planar-assets', content: urls.join(' ') } };
                if (!siteUrl) return [metadata];
                // Plain home/satellite visits can start the renderer alongside the shell.
                // The router resolves query links, alternate hosts and restored entries.
                // Emit compact JS so CDN whitespace folding preserves the verified bytes.
                const children = [
                    `if(location.origin===${JSON.stringify(new URL(siteUrl).origin)}&&`,
                    "(location.pathname==='/'||location.pathname==='/satellite/')&&",
                    '!location.search&&!history.state?.atlosMap){',
                    `for(const url of ${JSON.stringify(urls)}){`,
                    "const link=document.createElement('link');",
                    "link.rel=url.endsWith('.css')?'preload':'modulepreload';",
                    "if(link.rel==='preload')link.as='style';",
                    "link.crossOrigin='';link.href=url;document.head.append(link);}}",
                ].join('');
                return [metadata, { tag: 'script', injectTo: 'head', children }];
            },
        },
    };
}
