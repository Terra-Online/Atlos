import { sharedAssetsPlugin } from '../../scripts/lib/shared-assets.mjs';
import { bundleReport } from '../../scripts/lib/bundle-report.mjs';
import { buildSourcemaps } from '../../scripts/lib/build-sourcemaps.mjs';
import { faviconPlugin } from '../../scripts/lib/favicon.mjs';
import { fontShardsPlugin } from '../../scripts/fonts/vite-plugin.mjs';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { createHtmlPlugin } from 'vite-plugin-html';
import { entryCard } from '../../oem-relink/src/social-preview';
import { defineConfig, type UserConfig } from 'vite';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { getDeployChannel } from '../../scripts/release-channel.js';
import { resourceConfig } from '../../scripts/release-artifact.mjs';

const target = process.env.BUILD_TARGET === 'r2' ? 'r2' : 'oss';
const channel = getDeployChannel();
const talos = resolve(import.meta.dirname, '../..');
const fontAssetPattern = /\.(?:woff2?|otf|ttf)$/i;
const siteUrl = target === 'oss'
  ? (channel === 'beta' ? 'https://beta.opendfieldmap.cn' : 'https://opendfieldmap.cn')
  : (channel === 'beta' ? 'https://beta.opendfieldmap.org' : 'https://opendfieldmap.org');
const intelCard = entryCard('intel');
const htmlMetadata = target === 'oss'
  ? {
      lang: 'zh-CN',
      title: '档案收集专题｜终末地地图集',
      description: '终末地地图集档案收集专题，提供《明日方舟：终末地》档案获取方式、收集进度与地图点位查询。',
    }
  : {
      lang: 'en',
      title: 'Intel Archive - Open Endfield Map',
      description: intelCard.description,
    };

const intelHtmlMetadataPlugin = (): import('vite').Plugin => ({
  name: 'intel-html-metadata',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      const pairs: Array<[string, string]> = [
        ['%INTEL_HTML_LANG%', htmlMetadata.lang],
        ['%INTEL_PAGE_TITLE%', htmlMetadata.title],
        ['%INTEL_PAGE_DESCRIPTION%', htmlMetadata.description],
        ['%INTEL_PAGE_URL%', `${siteUrl}/intel/`],
        ['%INTEL_OG_IMAGE%', intelCard.image],
      ];
      return pairs.reduce((result, [token, value]) => result.split(token).join(value), html);
    },
  },
});

const INTEL_IMPORT_PREFIXES = ['OEA-0-', 'MAE-0-'] as const;
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const INTEL_IMPORT_DEBUG_PATH_PATTERN = new RegExp(
  `^\\/(?:intel\\/)?i\\/((?:${INTEL_IMPORT_PREFIXES.map(escapeRegex).join('|')})[A-Za-z0-9_-]+)\\/_debug\\/?$`,
);

const intelImportDebugPlugin = (): import('vite').Plugin => ({
  name: 'intel-import-debug-json',
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const pathname = request.url?.split('?')[0] ?? '';
      const match = pathname.match(INTEL_IMPORT_DEBUG_PATH_PATTERN);
      if (!match) {
        next();
        return;
      }

      const sendJson = (body: unknown, statusCode: number): void => {
        const json = JSON.stringify(body, null, 2);
        response.statusCode = statusCode;
        response.setHeader('content-type', 'application/json; charset=utf-8');
        response.setHeader('cache-control', 'no-store');
        response.end(json);
      };

      try {
        const token = match[1];
        const prefix = INTEL_IMPORT_PREFIXES.find((candidate) => token.startsWith(candidate));
        if (!prefix) throw new Error('The import token has an invalid prefix.');
        const encoded = token.slice(prefix.length);
        if (!encoded || encoded.includes('=') || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
          throw new Error('The import token is not valid base64url.');
        }
        const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const payload = JSON.parse(gunzipSync(Buffer.from(padded, 'base64')).toString('utf8')) as unknown;
        sendJson({ ok: true, payload }, 200);
      } catch (error) {
        sendJson({
          ok: false,
          error: error instanceof Error ? error.message : 'The import payload could not be decoded.',
        }, 400);
      }
    });
  },
});

export default defineConfig(async ({ command }): Promise<UserConfig> => {
  const building = command === 'build';
  const assetsHost = building
    ? (await resourceConfig(
        talos, process.env, { channel: getDeployChannel() }, target === 'r2' ? 'org' : 'cn',
      )).assetsHost
    : '';
  return {
    base: '/intel/',
    plugins: [
      faviconPlugin(),
      buildSourcemaps(),
      sharedAssetsPlugin(assetsHost),
      bundleReport('intel'), intelHtmlMetadataPlugin(), fontShardsPlugin('intel'), intelImportDebugPlugin(), react(), svgr(),
      // Compact before publishing so CDN whitespace optimization preserves the release fingerprint.
      createHtmlPlugin({
        minify: building,
        inject: {
          data: {
            isBeta: channel === 'beta',
            cdnOrigin: URL.canParse(assetsHost) ? new URL(assetsHost).origin : '',
            preconnectGoogleFonts: !building || target === 'r2',
          },
        },
      }),
    ],
    resolve: {
      alias: [
        { find: '@intel', replacement: resolve(import.meta.dirname, 'src') },
        { find: '@main', replacement: resolve(import.meta.dirname, '../../src') },
        { find: '@', replacement: resolve(import.meta.dirname, '../../src') },
      ],
    },
    define: {
      'import.meta.env.VITE_ORG_BETA': JSON.stringify(building && target === 'r2' && channel === 'beta' ? '1' : '0'),
      __INTEL_DEPLOY_CHANNEL__: JSON.stringify(channel),
    },
    server: {
      port: Number(process.env.INTEL_DEV_PORT || 5174),
      strictPort: true,
      fs: { allow: [talos] },
    },
    build: {
      reportCompressedSize: false,
      outDir: resolve(import.meta.dirname, `../../dist/apps/${target === 'r2' ? 'org' : 'cn'}-${channel}/intel`),
      emptyOutDir: true,
      assetsDir: 'assets',
      rollupOptions: {
        output: {
          entryFileNames: 'assets/intel-[hash].js',
          chunkFileNames: 'assets/intel-[name]-[hash].js',
          assetFileNames(assetInfo) {
            const sourceNames = [
              ...(assetInfo.originalFileNames || []),
              ...(assetInfo.names || []),
              assetInfo.name,
            ].filter(Boolean).map((value) => String(value).replace(/\\/g, '/'));
            if (sourceNames.some((value) => fontAssetPattern.test(value) && value.includes('/assets/fonts/'))) {
              const family = sourceNames.find((value) => value.includes('/assets/fonts/'))
                ?.match(/\/assets\/fonts\/([^/]+)\//)?.[1];
              if (family) return `assets/fonts/${family}/[name]-[hash][extname]`;
            }
            return 'assets/intel-[name]-[hash][extname]';
          },
        },
      },
    },
  };
});
