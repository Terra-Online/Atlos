import { planarAssetsPlugin } from '../../scripts/lib/planar-assets.mjs';
import { sharedAssetsPlugin } from '../../scripts/lib/shared-assets.mjs';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
    getDeployChannel,
    joinCdnPath,
} from '../../scripts/release-channel.js';
import { resourceConfig } from '../../scripts/release-artifact.mjs';
import { regionCatalog, regionManifests } from './scripts/release/asset-version.mjs';
import { mapDefines } from '../../scripts/lib/map-assets.mjs';
import { dialAssets, dialConfig } from './scripts/release/dial-release.mjs';
import react from '@vitejs/plugin-react';
import { defineConfig, type UserConfig } from 'vite';
import { createHtmlPlugin } from 'vite-plugin-html';
import { entryImage } from '../../oem-relink/src/social-preview';
import svgr from 'vite-plugin-svgr';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { fontShardsPlugin } from '../../scripts/fonts/vite-plugin.mjs';
import { bundleReport } from '../../scripts/lib/bundle-report.mjs';
import { buildSourcemaps } from '../../scripts/lib/build-sourcemaps.mjs';
import { faviconPlugin } from '../../scripts/lib/favicon.mjs';
import enUI from '../../src/locale/data/ui/en-US.json';
import zhUI from '../../src/locale/data/ui/zh-CN.json';
import type { GeometrySize, LandmarkSource, TerrainSource } from './src/model/region';
import type { WorldRegion } from './src/model/world';

const talos = resolve(import.meta.dirname, '../..');

// Keep the release asset set tied to the index and all reachable portals.
function releaseRegions(directory: string, data: ReturnType<typeof regionManifests>): string[] {
    const validCount = (count: number) => Number.isSafeInteger(count) && count >= 0 && count % 3 === 0;
    function matchesGeometry(bytes: Buffer, parts: GeometrySize[]): boolean {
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

    const { files: metadata, manifests, world } = data as {
        files: string[];
        manifests: Map<string, TerrainSource & LandmarkSource>;
        world: { binary: string; regions: WorldRegion[] };
    };
    const files = metadata.map((file) => resolve(directory, file));
    const terrainSources = new Map<string, string>();
    for (const { level, binary, batches, landmark } of manifests.values()) {
        const binaryPath = resolve(directory, binary);
        const bytes = readFileSync(binaryPath);
        const hash = createHash('sha256')
            .update(bytes)
            .digest('hex')
            .slice(0, 12);
        if (!matchesGeometry(bytes, batches) || binary !== `${level}-${hash}.bin`)
            throw new Error(
                `Layers geometry for ${level} does not match its manifest.`,
            );
        files.push(binaryPath);
        terrainSources.set(level, JSON.stringify({ binary, batches, landmark }));
        if (landmark) {
            const { binary, rotors = [] } = landmark;
            if (!new RegExp(`^${level}-landmarks-[a-f0-9]{12}[.]bin$`).test(binary)) {
                throw new Error(`Invalid landmark asset for ${level}.`);
            }
            const file = resolve(directory, binary);
            const mesh = readFileSync(file);
            const hash = createHash('sha256').update(mesh).digest('hex').slice(0, 12);
            if (!matchesGeometry(mesh, [landmark, ...rotors]) || binary !== `${level}-landmarks-${hash}.bin`) {
                throw new Error(`Landmark geometry for ${level} does not match its manifest.`);
            }
            files.push(file);
        }
    }
    for (const { level, terrain, landmark } of world.regions) {
        if (terrainSources.get(level) !== JSON.stringify({ ...terrain, landmark }))
            throw new Error(`Layers overview terrain for ${level} differs from the regional data.`);
    }
    const worldMesh = resolve(directory, world.binary);
    const bytes = readFileSync(worldMesh);
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    if (world.binary !== `world-${hash}.bin` ||
        !matchesGeometry(bytes, world.regions.map(({ relief }) => relief)))
        throw new Error('Layers overview geometry does not match its manifest.');
    files.push(worldMesh);
    return files;
}

export default defineConfig(async ({ command }): Promise<UserConfig> => {
    const building = command === 'build';
    const org = process.env.BUILD_TARGET === 'r2';
    const titleUI = org ? enUI : zhUI;
    const pageTitle = titleUI.detail.noclip.layers + (org ? ' - ' : '｜') + titleUI.meta.title;
    const channel = getDeployChannel();
    const siteUrl = org
        ? (channel === 'beta' ? 'https://beta.opendfieldmap.org' : 'https://opendfieldmap.org')
        : (channel === 'beta' ? 'https://beta.opendfieldmap.cn' : 'https://opendfieldmap.cn');
    const pageDescription = org
        ? 'Diorama preview of Arknights: Endfield on Open Endfield Map.'
        : '终末地地图集的箱庭预览，查看《明日方舟：终末地》的分层场景。';
    const sourceOnly = process.env.ATLOS_SOURCE_ONLY === '1';
    const directory = resolve(import.meta.dirname, 'public/regions');
    const metadata = building && !sourceOnly ? regionManifests(directory) : undefined;
    const regions = metadata ? releaseRegions(directory, metadata) : [];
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
    const catalog = metadata ? regionCatalog(assetsHost, directory, metadata) : undefined;
    const dial = dialConfig({ building, sourceOnly, assetsHost, devBase: '/dial/assets/' });
    if (building && !sourceOnly && !dial.ready)
        throw new Error('Layers Diorama files are missing. Run pnpm assets install in Atlos-assets.');
    // CN serves the Layers bundles from OSS. CSS assets must carry the same
    // release prefix as their stylesheet after a browser resolves its URL.
    const base = org ? '/layer/' : joinCdnPath(assetsHost, 'layer') + '/';
    return {
        base: building ? base : '/',
        publicDir: building ? false : undefined,
        build: {
            emptyOutDir: true,
            reportCompressedSize: false,
            target: 'es2020',
            // Layers currently ships a 1.31 MB entry and an 0.87 MB surface
            // chunk. Keep the warning close to that measured baseline.
            chunkSizeWarningLimit: 1400,
        },
        // Keep Sass compilation off the thread running Rollup's module graph.
        css: building ? { preprocessorMaxWorkers: 2 } : undefined,
        plugins: [
            faviconPlugin(),
            bundleReport('layers'),
            buildSourcemaps(),
            planarAssetsPlugin(base),
            sharedAssetsPlugin(assetsHost),
            {
                name: 'layers-html-metadata',
                transformIndexHtml: {
                    order: 'pre',
                    handler: (html) => {
                        const pairs: Array<[string, string]> = [
                            ['%LAYERS_HTML_LANG%', org ? 'en' : 'zh-CN'],
                            ['%LAYERS_PAGE_TITLE%', pageTitle],
                            ['%LAYERS_PAGE_DESCRIPTION%', pageDescription],
                            ['%LAYERS_PAGE_URL%', `${siteUrl}/layer/`],
                            ['%LAYERS_OG_IMAGE%', entryImage('layer')],
                        ];
                        return pairs.reduce((result, [token, value]) => result.split(token).join(value), html);
                    },
                },
            },
            createHtmlPlugin({
                minify: false,
                inject: {
                    data: {
                        isBeta: channel === 'beta',
                        cdnOrigin: URL.canParse(assetsHost) ? new URL(assetsHost).origin : '',
                        preconnectGoogleFonts: true,
                    },
                },
            }),
            dial.catalogs && {
                name: 'layers-dial-catalogs',
                generateBundle() {
                    for (const [name, source] of Object.entries(dial.catalogs ?? {})) {
                        this.emitFile({ type: 'asset', fileName: `dial/${dial.version}/assets/${name}`, source });
                    }
                },
            },
            fontShardsPlugin(),
            react(),
            svgr({ esbuildOptions: { sourcemap: false } }),
            ...(catalog
                ? [
                      viteStaticCopy({
                          targets: [
                              { src: regions.filter((file) => file.endsWith('.json')), dest: `regions/${catalog.version}` },
                              { src: regions.filter((file) => file.endsWith('.bin')), dest: 'regions' },
                              { src: dial.files.map((file: string) => resolve(dialAssets, file)), dest: `dial/${dial.version}/assets` },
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
        optimizeDeps: { entries: ['index.html', 'src/components/surface/LayerSurface.tsx'] },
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
            ...await mapDefines(talos, building, catalog),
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
