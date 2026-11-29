import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
    getDeployChannel,
    joinCdnPath,
} from '../../scripts/release-channel.js';
import { resourceConfig } from '../../scripts/release-artifact.mjs';
import { regionCatalog } from './asset-version.mjs';
import { dialAssets, dialConfig } from './dial-release.mjs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { createHtmlPlugin } from 'vite-plugin-html';
import svgr from 'vite-plugin-svgr';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { fontShardsPlugin } from '../../scripts/fonts/vite-plugin.mjs';
import { bundleReport } from '../../scripts/lib/bundle-report.mjs';
import { faviconPlugin } from '../../scripts/lib/favicon.mjs';
import enUI from '../../src/locale/data/ui/en-US.json';
import zhUI from '../../src/locale/data/ui/zh-CN.json';

const talos = resolve(import.meta.dirname, '../..');

// Keep the release asset set tied to the index and all reachable portals.
function releaseRegions(directory: string): string[] {
    type Size = { positions: number; indices: number; indexType?: 'u16' | 'u32' };
    const validCount = (count: number) => Number.isSafeInteger(count) && count >= 0 && count % 3 === 0;
    function matchesGeometry(bytes: Buffer, parts: Size[]): boolean {
        let offset = 0;
        for (const { positions, indices, indexType } of parts) {
            if (!validCount(positions) || !validCount(indices) ||
                (indexType !== undefined && indexType !== 'u16' && indexType !== 'u32')) return false;
            const narrow = indexType === 'u16';
            offset += positions * 4 + indices * (narrow ? 2 : 4);
            if (narrow && indices % 2) {
                if (offset + 2 > bytes.length || bytes.readUInt16LE(offset) !== 0) return false;
                offset += 2;
            }
        }
        return offset === bytes.length;
    }

    const indexPath = resolve(directory, 'index.json');
    if (!existsSync(indexPath))
        throw new Error(
            'Layers data is missing. Run pnpm --filter @atlos/layers data.',
        );

    const index = JSON.parse(readFileSync(indexPath, 'utf8'));
    if (index.version !== 2 || !index.regions?.WL_11)
        throw new Error(
            'Layers data index is invalid. Regenerate the Layers data.',
        );

    const files = [indexPath];
    const terrainSources = new Map<string, string>();
    const visited = new Set<string>();
    const pending = Object.entries<string>(index.regions);
    for (const [subregion, level] of pending) {
        if (
            !/^(?:WL|VL|ES|DJ)_\d+$/.test(subregion) ||
            !/^(?:map0[12]_lv|indie_dg|dung01_wrdg|base01_lv)\d{3}$/.test(level)
        )
            throw new Error(
                `Invalid Layers destination: ${subregion}/${level}.`,
            );
        const destination = `${subregion}/${level}`;
        if (visited.has(destination)) continue;
        visited.add(destination);

        const manifestPath = resolve(directory, `${level}.json`);
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (
            manifest.version !== 2 ||
            manifest.level !== level ||
            manifest.subregion !== subregion ||
            !new RegExp(`^${level}-[a-f0-9]{12}\\.bin$`).test(manifest.binary)
        )
            throw new Error(`Layers data for ${level} is incompatible.`);

        const binaryPath = resolve(directory, manifest.binary);
        const bytes = readFileSync(binaryPath);
        const hash = createHash('sha256')
            .update(bytes)
            .digest('hex')
            .slice(0, 12);
        if (!matchesGeometry(bytes, manifest.batches) || manifest.binary !== `${level}-${hash}.bin`)
            throw new Error(
                `Layers geometry for ${level} does not match its manifest.`,
            );
        files.push(manifestPath, binaryPath);
        terrainSources.set(level, JSON.stringify({ binary: manifest.binary, batches: manifest.batches, landmark: manifest.landmark }));
        if (manifest.landmark) {
            const { binary, rotors = [] } = manifest.landmark;
            if (!new RegExp(`^${level}-landmarks-[a-f0-9]{12}[.]bin$`).test(binary)) {
                throw new Error(`Invalid landmark asset for ${level}.`);
            }
            const file = resolve(directory, binary);
            const mesh = readFileSync(file);
            const hash = createHash('sha256').update(mesh).digest('hex').slice(0, 12);
            if (!matchesGeometry(mesh, [manifest.landmark, ...rotors]) || binary !== `${level}-landmarks-${hash}.bin`) {
                throw new Error(`Landmark geometry for ${level} does not match its manifest.`);
            }
            files.push(file);
        }
        for (const portal of manifest.portals)
            pending.push([portal.subregion, portal.target]);
    }
    const worldPath = resolve(directory, 'world.json');
    if (!existsSync(worldPath)) throw new Error('Layers overview data is missing. Regenerate the Layers data.');
    const world = JSON.parse(readFileSync(worldPath, 'utf8'));
    if (world.version !== 2 || !/^world-[a-f0-9]{12}\.bin$/.test(world.binary) ||
        world.regions.length !== Object.keys(index.regions).length ||
        new Set(world.regions.map(({ subregion }: { subregion: string }) => subregion)).size !== world.regions.length ||
        world.regions.some(({ level, subregion }: { level: string; subregion: string }) => index.regions[subregion] !== level))
        throw new Error('Layers overview does not match the region index.');
    for (const { level, terrain, landmark } of world.regions) {
        if (terrainSources.get(level) !== JSON.stringify({ ...terrain, landmark }))
            throw new Error(`Layers overview terrain for ${level} differs from the regional data.`);
    }
    const worldMesh = resolve(directory, world.binary);
    const bytes = readFileSync(worldMesh);
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    if (world.binary !== `world-${hash}.bin` ||
        !matchesGeometry(bytes, world.regions.map(({ relief }: { relief: Size }) => relief)))
        throw new Error('Layers overview geometry does not match its manifest.');
    files.push(worldPath, worldMesh);
    return files;
}

export default defineConfig(async ({ command }) => {
    const building = command === 'build';
    const org = process.env.BUILD_TARGET === 'r2';
    const titleUI = org ? enUI : zhUI;
    const pageTitle = titleUI.detail.noclip.layers + (org ? ' - ' : '｜') + titleUI.meta.title;
    const sourceOnly = process.env.ATLOS_SOURCE_ONLY === '1';
    const regions =
        building && !sourceOnly
            ? releaseRegions(resolve(import.meta.dirname, 'public/regions'))
            : [];
    const assetsHost = building
        ? (
              await resourceConfig(
                  talos,
                  process.env,
                  { channel: getDeployChannel() },
                  org ? 'org' : 'cn',
              )
          ).assetsHost
        : '';
    const catalog = regions.length ? regionCatalog(assetsHost) : undefined;
    const dial = dialConfig({ building, sourceOnly, assetsHost, devBase: '/dial/assets/' });
    if (building && !sourceOnly && !dial.ready)
        throw new Error('Layers Diorama files are missing. Run pnpm --filter @atlos/layers dial:prepare.');
    // CN serves the Layers bundles from OSS. CSS assets must carry the same
    // release prefix as their stylesheet after a browser resolves its URL.
    const base = org ? '/layer/' : joinCdnPath(assetsHost, 'layer') + '/';
    return {
        base: building ? base : '/',
        publicDir: building ? false : undefined,
        build: { emptyOutDir: true },
        plugins: [
            faviconPlugin(),
            bundleReport('layers'),
            {
                name: 'layers-html-metadata',
                transformIndexHtml: {
                    order: 'pre',
                    handler: (html) => html
                        .replace('%LAYERS_HTML_LANG%', org ? 'en' : 'zh-CN')
                        .replace('%LAYERS_PAGE_TITLE%', () => pageTitle),
                },
            },
            createHtmlPlugin({
                minify: false,
                inject: {
                    data: {
                        cdnOrigin: URL.canParse(assetsHost) ? new URL(assetsHost).origin : '',
                        preconnectGoogleFonts: !building || org,
                    },
                },
            }),
            fontShardsPlugin(),
            react(),
            svgr(),
            ...(catalog
                ? [
                      viteStaticCopy({
                          targets: [
                              { src: regions.filter((file) => file.endsWith('.json')), dest: `regions/${catalog.version}` },
                              { src: regions.filter((file) => file.endsWith('.bin')), dest: 'regions' },
                              { src: dialAssets, dest: `dial/${dial.version}` },
                          ],
                      }),
                  ]
                : []),
            ...(!building
                ? [
                      viteStaticCopy({
                          targets: [
                              ...['marker', 'item', 'category', 'emoji'].map(
                                  (category) => ({
                                      src: resolve(
                                          talos,
                                          'src/assets/images',
                                          category,
                                      ),
                                      dest: 'assets/images',
                                  }),
                              ),
                              {
                                  src: resolve(talos, 'public/files'),
                                  dest: '.',
                              },
                              {
                                  src: resolve(talos, 'public/search/docs'),
                                  dest: 'search',
                              },
                              ...['clips', 'satellite'].map((source) => ({
                                  src: resolve(talos, 'public', source),
                                  dest: '.',
                              })),
                          ].filter(({ src }) => existsSync(src)),
                      }),
                  ]
                : []),
        ],
        resolve: {
            alias: { '@': resolve(talos, 'src'), '@dial-runtime': dial.entry },
            dedupe: ['react', 'react-dom'],
        },
        optimizeDeps: { entries: ['index.html', 'src/LayerSurface.tsx'] },
        define: {
            __ASSETS_HOST: JSON.stringify(assetsHost),
            'import.meta.env.VITE_LAYERS_DIAL_ASSETS': JSON.stringify(dial.assetBase),
            'import.meta.env.VITE_LAYERS_MANIFEST_BASE': JSON.stringify(catalog?.base ?? (building ? '/layer/regions/' : '/regions/')),
            'import.meta.env.VITE_LAYERS_GEOMETRY_BASE': JSON.stringify(
                building
                    ? joinCdnPath(assetsHost, 'layer/regions') + '/'
                    : '',
            ),
            __APP_VERSION__: JSON.stringify(''),
            __SEARCH_DOC_VERSIONS__: '{}',
        },
        envDir: talos,
        server: {
            host: '127.0.0.1',
            port: 5177,
            strictPort: true,
            fs: { allow: [talos] },
        },
    };
});
