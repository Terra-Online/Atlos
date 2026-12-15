import { sharedAssetsPlugin } from './scripts/lib/shared-assets.mjs';
import { bundleReport } from './scripts/lib/bundle-report.mjs';
import { buildSourcemaps } from './scripts/lib/build-sourcemaps.mjs';
import { archiveImagesPlugin } from './scripts/lib/archive-images.mjs';
import { planarAssetsPlugin } from './scripts/lib/planar-assets.mjs';
import { startupProbe } from './scripts/lib/startup-probe.mjs';
import { getSearchDocVersions } from './scripts/lib/search-doc-versions.mjs';
import { fontShardsPlugin } from './scripts/fonts/vite-plugin.mjs';
import { regionCatalog } from './apps/layers/scripts/release/asset-version.mjs';
import { dialConfig } from './apps/layers/scripts/release/dial-release.mjs';
import { defineConfig, normalizePath } from 'vite';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { resolve } from 'path';
import fs, { existsSync } from 'fs';
import autoprefixer from 'autoprefixer';
import { createHtmlPlugin } from 'vite-plugin-html';
import { collectTileVersions } from './scripts/tile-index.js';
import { entryCard } from './oem-relink/src/social-preview';
import {
    getDeployChannel,
    joinCdnPath,
    resolveDeployPrefix,
} from './scripts/release-channel.js';

// 通过 BUILD_TARGET 选择使用的配置：
// - 默认 / 未设置：使用 config/config.json（阿里云 OSS / .cn）
// - BUILD_TARGET=r2：使用 config/config.r2.json（Cloudflare R2 / .org）
const buildTarget = process.env.BUILD_TARGET === 'r2' ? 'r2' : 'oss';
const buildOutDir = process.env.BUILD_OUT_DIR || `dist/${buildTarget}`;
const configPath =
    buildTarget === 'r2' ? './config/config.r2.json' : './config/config.json';
const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
const deployChannel = getDeployChannel();

const basePrefix =
    buildTarget === 'r2'
        ? config?.web?.build?.r2?.prefix
        : config?.web?.build?.oss?.prefix;
const { prefix: resolvedPrefix, source: prefixSource } = resolveDeployPrefix({
    basePrefix,
    channel: deployChannel,
    target: buildTarget,
    deployChannels: config?.web?.build?.deployChannels,
});

const channelSiteUrl =
    config?.web?.build?.deployChannels?.[deployChannel]?.siteUrl;
const defaultSiteUrl =
    buildTarget === 'r2'
        ? deployChannel === 'beta'
            ? 'https://beta.opendfieldmap.org'
            : 'https://opendfieldmap.org'
        : deployChannel === 'beta'
          ? 'https://beta.opendfieldmap.cn'
          : 'https://opendfieldmap.cn';
const siteUrl = channelSiteUrl || defaultSiteUrl;

// Define meta info based on build target
const metaInfo = buildTarget === 'r2' 
    ? {
        title: "Open Endfield Map - Arknights: Endfield Interactive Map",
        description: "Open Endfield Map is an open-source online map for Arknights: Endfield.",
                ogUrl: siteUrl,
        keywords: "Endfield Map, Arknights: Endfield, Endfield, endfield, Arknights, Atlos, online map, interactive map, full-collection"
      }
    : {
        title: "终末地地图集 - 明日方舟：终末地交互式资源点位地图全集",
        description: "终末地地图集 (Open Endfield Map) 是明日方舟：终末地的开源在线地图，提供交互式地图、物品收集和战略规划工具。",
                ogUrl: siteUrl,
        keywords: "终末地地图, 明日方舟：终末地, 终末地, 全收集, 终末地WIKI, Arknights Endfield, Atlos, 在线地图, 交互式地图"
      };

const isProd = process.env.NODE_ENV === 'production';
// vite-plugin-inspect writes an inspection report on every build; opt in with
// INSPECT=1 when analysing a build instead of paying that cost in production.
const IS_INSPECT_ENABLED = process.env.INSPECT === '1';
const cdnHost = config.web.build.cdn || '';
const assetsHost = isProd
    ? joinCdnPath(cdnHost, resolvedPrefix)
    : '';
const dial = dialConfig({ building: isProd, sourceOnly: process.env.ATLOS_SOURCE_ONLY === '1', assetsHost });

const searchDocVersions = getSearchDocVersions(resolve(__dirname, 'public/search/docs'));
const excludedClipDirNames = new Set(['jinlong']);
const scriptExts = new Set(['.py', '.sh', '.js', '.mjs', '.ts', '.bash', '.zsh']);
const historicalMarkerDataPattern = /src\/data\/marker\/data\/\d{8}\//;

const isExcludedClipDir = (name) => excludedClipDirNames.has(name.toLowerCase());
const tileVersions = isProd && process.env.ATLOS_SOURCE_ONLY !== '1'
    ? collectTileVersions(resolve(__dirname, 'public'), isExcludedClipDir)
    : undefined;
// Vite can fail before it reaches the hook that awaits the original promise.
tileVersions?.catch(() => {});

const stableFontAssetFamilies = new Set(['Fedra', 'Novecento', 'UD_ShinGo', 'Harmony']);
const fontAssetExtPattern = /\.(?:woff2?|otf|ttf)$/i;

const getStableFontAssetFamily = (assetInfo) => {
    const sources = [
        ...(assetInfo.originalFileNames || []),
        ...(assetInfo.names || []),
        assetInfo.name,
    ].filter(Boolean);

    for (const source of sources) {
        const normalized = String(source).replace(/\\/g, '/');
        if (!fontAssetExtPattern.test(normalized)) continue;

        const fontPathMatch = normalized.match(/(?:^|\/)(?:src\/)?assets\/fonts\/([^/]+)\//);
        if (fontPathMatch && stableFontAssetFamilies.has(fontPathMatch[1])) {
            return fontPathMatch[1];
        }

        const filename = normalized.split('/').pop() || '';
        if (filename.startsWith('FedraSansPro-')) return 'Fedra';
        if (
            filename.startsWith('Novecento-') ||
            filename.startsWith('NWBold+') ||
            filename.startsWith('NWDemiBold+') ||
            filename.startsWith('NWMed+')
        ) {
            return 'Novecento';
        }
    }

    return undefined;
};

if (isProd) {
    console.log(
        `[vite] target=${buildTarget} channel=${deployChannel} prefix=${resolvedPrefix || '/'} source=${prefixSource} siteUrl=${siteUrl}`,
    );
}

const cleanDistClipsPlugin = () => {
    let distDir = resolve(__dirname, 'dist');

    const removeScriptFiles = (dir) => {
        if (!existsSync(dir)) return;

        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = resolve(dir, entry.name);
            if (entry.isDirectory()) {
                removeScriptFiles(fullPath);
                continue;
            }

            if (scriptExts.has(entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase())) {
                fs.rmSync(fullPath, { force: true });
            }
        }
    };

    return {
        name: 'clean-dist-clips',
        apply: 'build',
        configResolved(resolvedConfig) {
            distDir = resolve(resolvedConfig.root, resolvedConfig.build.outDir);
        },
        closeBundle() {
            for (const source of ['clips', 'satellite']) {
                const clipsDir = resolve(distDir, source);
                if (!existsSync(clipsDir)) continue;

                const entries = fs.readdirSync(clipsDir, { withFileTypes: true });
                for (const entry of entries) {
                    const fullPath = resolve(clipsDir, entry.name);
                    if (entry.isDirectory()) {
                        if (isExcludedClipDir(entry.name)) {
                            fs.rmSync(fullPath, { recursive: true, force: true });
                        }
                        continue;
                    }

                    if (source === 'satellite' && entry.name === 'index.html') continue;

                    fs.rmSync(fullPath, { force: true });
                }

                removeScriptFiles(clipsDir);
            }
        },
    };
};

const satelliteEntryPlugin = () => ({
    name: 'satellite-entry',
    enforce: 'post',
    apply: 'build',
    generateBundle(_options, bundle) {
        const entry = bundle['index.html'];
        if (entry?.type !== 'asset') return;
        const html = typeof entry.source === 'string'
            ? entry.source
            : new TextDecoder().decode(entry.source);
        const card = entryCard('satellite');
        const preview = html
            .split(`${siteUrl}/og_preview.jpg`).join(card.image)
            .split(`content="${metaInfo.title}"`).join(`content="${card.title}"`)
            .split(`content="${metaInfo.description}"`).join(`content="${card.description}"`)
            .replace(`property="og:url" content="${siteUrl}"`, `property="og:url" content="${siteUrl}/satellite/"`);
        const source = /<meta\s+name=["']robots["']/i.test(preview)
            ? preview
            : preview.replace(
                /<head[^>]*>/i,
                (head) => `${head}<meta name="robots" content="noindex, follow">`,
            );
        this.emitFile({ type: 'asset', fileName: 'satellite/index.html', source });
    },
});

const cleanDistSeoPointsPlugin = () => {
    let distDir = resolve(__dirname, 'dist');

    return {
        name: 'clean-dist-seo-points',
        enforce: 'post',
        configResolved(resolvedConfig) {
            distDir = resolve(resolvedConfig.root, resolvedConfig.build.outDir);
        },
        writeBundle() {
            const pointsDir = resolve(distDir, 'seo/points');
            if (!existsSync(pointsDir)) return;

            const entries = fs.readdirSync(pointsDir, { withFileTypes: true });
            for (const entry of entries) {
                const fullPath = resolve(pointsDir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name !== buildTarget) {
                        fs.rmSync(fullPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
                    }
                    continue;
                }

                if (/^[0-9a-zA-Z]{7}\.html$/.test(entry.name)) {
                    fs.rmSync(fullPath, { force: true });
                }
            }
        },
    };
};

// https://vite.dev/config/
export default defineConfig({
    // publicDir: false, // Disabled to allow standard Vite public directory behavior
    plugins: [
        {
            name: 'exclude-development-preview-translations',
            apply: 'build',
            enforce: 'pre',
            transform(code, id) {
                if (!/\/src\/locale\/data\/ui\/[^/]+\.json$/.test(id)) return null;
                const data = JSON.parse(code);
                if (data.detail?.noclip) {
                    // The diorama action is public. Keep other preview labels in development.
                    const { title, layers } = data.detail.noclip;
                    data.detail.noclip = { title, layers };
                }
                return { code: JSON.stringify(data), map: null };
            },
        },
        bundleReport('main'),
        buildSourcemaps(),
        sharedAssetsPlugin(assetsHost),
        startupProbe(),
        fontShardsPlugin(),
        tileVersions && {
            name: 'atlos-tile-versions',
            config: {
                order: 'post',
                async handler(config) {
                    // Hash while other config hooks load fonts and start staged copying.
                    // Fill the default before Vite applies environment-level defines.
                    const versions = await tileVersions;
                    if (config.define?.__TILE_VERSIONS__ === undefined) {
                        return { define: { __TILE_VERSIONS__: JSON.stringify(versions) } };
                    }
                },
            },
        },
        react(),
        // SVGR returns map: null even when its esbuild transform produces a map.
        svgr({ esbuildOptions: { sourcemap: false } }),
        createHtmlPlugin({
            minify: true,
            inject: {
                data: {
                    title: metaInfo.title,
                    description: metaInfo.description,
                    ogUrl: metaInfo.ogUrl,
                    isBeta: deployChannel === 'beta',
                    keywords: metaInfo.keywords,
                    cdnOrigin: URL.canParse(cdnHost) ? new URL(cdnHost).origin : '',
                    preconnectGoogleFonts: !isProd || buildTarget === 'r2',
                },
            },
        }),
        planarAssetsPlugin(assetsHost, siteUrl),
        satelliteEntryPlugin(),
        process.env.ATLOS_SOURCE_ONLY !== '1' && archiveImagesPlugin(),
        // 只复制存在的目录，避免构建失败
        viteStaticCopy({
            targets: [
                {
                    src: 'src/assets/images/marker',
                    dest: 'assets/images',
                },
                {
                    src: 'src/assets/images/item',
                    dest: 'assets/images',
                },
                {
                    src: 'src/assets/images/category',
                    dest: 'assets/images',
                },
                {
                    src: 'src/assets/images/emoji',
                    dest: 'assets/images',
                },
            ]
                .filter((target) => existsSync(target.src))
                // Vite serves and copies both tile trees directly from public/.
                .concat(
                    !isProd && existsSync('apps/layers/public/regions')
                        ? [{ src: 'apps/layers/public/regions', dest: 'layer' }] : [],
                    !isProd && dial.ready ? [{ src: 'apps/layers/public/dial/assets', dest: 'layer/dial' }] : []),
        }),
        cleanDistClipsPlugin(),
        cleanDistSeoPointsPlugin(),
        // Only useful while inspecting a dev or analysis build; it slows down
        // and adds noise to production output.
        ...(IS_INSPECT_ENABLED ? [(await import('vite-plugin-inspect')).default()] : []),
    ],
    base: assetsHost,
    define: {
        __ASSETS_HOST: JSON.stringify(assetsHost),
        __TILE_VERSIONS__: tileVersions ? undefined : '{}',
        __SEARCH_DOC_VERSIONS__: JSON.stringify(searchDocVersions),
        'import.meta.env.VITE_LAYERS_DIAL_ASSETS': JSON.stringify(dial.assetBase),
        'import.meta.env.VITE_LAYERS_MANIFEST_BASE': JSON.stringify(
            isProd && process.env.ATLOS_SOURCE_ONLY !== '1' ? regionCatalog(assetsHost).base : '/layer/regions/',
        ),
        'import.meta.env.VITE_LAYERS_GEOMETRY_BASE': JSON.stringify(
            isProd ? joinCdnPath(assetsHost, 'layer/regions') + '/' : '',
        ),
    },
    resolve: {
        alias: {
            '@': resolve(__dirname, 'src'),
            '@dial-runtime': dial.entry,
            '@/components': resolve(__dirname, 'src/component'),
            '@/data': resolve(__dirname, 'src/data'),
            '@/assets': resolve(__dirname, 'src/assets'),
            '@/styles': resolve(__dirname, 'src/styles'),
        },
        extensions: ['.mjs', '.js', '.ts', '.jsx', '.tsx', '.json'],
    },
    esbuild: {
        loader: 'tsx',
        include: /(?:src|test-support)\/.*\.(jsx?|tsx?)$/,
        exclude: [],
    },
    optimizeDeps: {
        // Archived SEO builds under dist/ are outputs, never dependency entries.
        entries: ['index.html', 'apps/layers/src/components/surface/LayerSurface.tsx'],
        esbuildOptions: {
            loader: {
                '.js': 'jsx',
                '.ts': 'tsx',
                '.tsx': 'tsx',
            },
        },
    },
    css: {
        preprocessorMaxWorkers: 2,
        postcss: {
            plugins: [autoprefixer()],
        },
    },
    server: {
        warmup: { clientFiles: ['./src/main.tsx', './src/pages/MapPage.tsx', './src/pages/map/planar.ts'] },
        // A release or workflow test can generate thousands of point pages
        // beside the dev server. Only source HTML should trigger a reload.
        watch: {
            ignored: ['dist', '.pages-dist', '.release-work', '.cache/workflow-test-*', '.cache/archive-build-*']
                .map((dir) => normalizePath(resolve(__dirname, dir)) + '/**'),
        },
        proxy: {
            '/intel': {
                target: 'http://127.0.0.1:5174',
                changeOrigin: true,
                ws: true,
                rewrite: (requestPath) => requestPath.replace(/^\/intel(?=[?#]|$)/, '/intel/'),
            },
            '/me': {
                target: 'http://127.0.0.1:5175',
                changeOrigin: true,
                ws: true,
                rewrite: (requestPath) => requestPath.replace(/^\/me(?=[?#]|$)/, '/me/'),
            },
            '/proxy/skport-auth': {
                target: 'https://as.gryphline.com',
                changeOrigin: true,
                secure: true,
                rewrite: (path) => path.replace(/^\/proxy\/skport-auth/, ''),
            },
            '/proxy/skport-api': {
                target: 'https://zonai.skport.com',
                changeOrigin: true,
                secure: true,
                rewrite: (path) => path.replace(/^\/proxy\/skport-api/, ''),
            },
            '/proxy/skland-auth': {
                target: 'https://as.hypergryph.com',
                changeOrigin: true,
                secure: true,
                rewrite: (path) => path.replace(/^\/proxy\/skland-auth/, ''),
            },
            '/proxy/skland-api': {
                target: 'https://zonai.skland.com',
                changeOrigin: true,
                secure: true,
                rewrite: (path) => path.replace(/^\/proxy\/skland-api/, ''),
            },
        },
    },
    build: {
        reportCompressedSize: false,
        outDir: buildOutDir,
        emptyOutDir: true,
        rollupOptions: {
            external: [
                // Exclude dated legacy marker snapshots from accidental glob/import expansion.
                historicalMarkerDataPattern,
            ],
            output: {
                entryFileNames: 'assets/[name]-[hash:12].js',
                chunkFileNames: 'assets/[name]-[hash:12].js',
                assetFileNames(assetInfo) {
                    const stableFontFamily = getStableFontAssetFamily(assetInfo);
                    if (stableFontFamily) {
                        return `assets/fonts/${stableFontFamily}/[name]-[hash][extname]`;
                    }

                    return 'assets/[name]-[hash:12][extname]';
                },
                manualChunks(id) {
                    if (!id.includes('/node_modules/')) return undefined;

                    // 手动归并 React 核心运行时，确保它们在同一个 chunk
                    if (/\/node_modules\/(react|react-dom|scheduler|react-is)\//.test(id)) {
                        return 'vendor-react';
                    }

                    return undefined;
                },
            },
        },
    },
});
