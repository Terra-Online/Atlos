import { sharedAssetsPlugin } from '../../scripts/lib/shared-assets.mjs';
import { bundleReport } from '../../scripts/lib/bundle-report.mjs';
import { buildSourcemaps } from '../../scripts/lib/build-sourcemaps.mjs';
import { faviconPlugin } from '../../scripts/lib/favicon.mjs';
import { fontShardsPlugin } from '../../scripts/fonts/vite-plugin.mjs';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { createHtmlPlugin } from 'vite-plugin-html';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { defineConfig, type UserConfig } from 'vite';
import { resolve } from 'node:path';
import { getDeployChannel } from '../../scripts/release-channel.js';
import { resourceConfig } from '../../scripts/release-artifact.mjs';

const target = process.env.BUILD_TARGET === 'r2' ? 'r2' : 'oss';
const envDir = resolve(import.meta.dirname, '../..');
const htmlMetadata =
    target === 'oss'
        ? {
              lang: 'zh-CN',
              title: '用户中心｜终末地地图集',
              description:
                  '终末地地图集用户中心，管理个人资料、提交内容与绑定账户。',
          }
        : {
              lang: 'en',
              title: 'User Center - Open Endfield Map',
              description:
                  'Manage your profile, contributions and linked accounts on Open Endfield Map.',
          };

const htmlMetadataPlugin = (): import('vite').Plugin => ({
    name: 'user-hub-html-metadata',
    transformIndexHtml: {
        order: 'pre',
        handler(html) {
            return html
                .replace('%HUB_HTML_LANG%', htmlMetadata.lang)
                .replace('%HUB_PAGE_TITLE%', htmlMetadata.title)
                .replace('%HUB_PAGE_DESCRIPTION%', htmlMetadata.description);
        },
    },
});

export default defineConfig(async ({ command }) => {
    const assetsHost = command === 'serve'
        ? '/me'
        : (await resourceConfig(
              envDir,
              process.env,
              { channel: getDeployChannel() },
              target === 'r2' ? 'org' : 'cn',
          )).assetsHost;
    return {
        base: '/me/',
        envDir,
        plugins: [
            faviconPlugin(),
            bundleReport('user-hub'),
            buildSourcemaps(),
            sharedAssetsPlugin(assetsHost),
            htmlMetadataPlugin(),
            fontShardsPlugin('user-hub'),
            react(),
            svgr(),
            // Compact before publishing so CDN whitespace optimization preserves the release fingerprint.
            createHtmlPlugin({
                minify: command === 'build',
                inject: {
                    data: {
                        cdnOrigin: URL.canParse(assetsHost) ? new URL(assetsHost).origin : '',
                        preconnectGoogleFonts: command === 'serve' || target === 'r2',
                    },
                },
            }),
            ...(command === 'serve'
                ? [
                      viteStaticCopy({
                          targets: [
                              {
                                  src: resolve(
                                      envDir,
                                      'src/assets/images/emoji',
                                  ),
                                  dest: 'assets/images',
                              },
                          ],
                      }),
                  ]
                : []),
        ],
        resolve: {
            alias: [
                {
                    find: '@hub',
                    replacement: resolve(import.meta.dirname, 'src'),
                },
                {
                    find: '@main',
                    replacement: resolve(import.meta.dirname, '../../src'),
                },
                {
                    find: '@',
                    replacement: resolve(import.meta.dirname, '../../src'),
                },
            ],
        },
        define: {
            'import.meta.env.VITE_ORG_BETA': JSON.stringify(command === 'build' && target === 'r2' && getDeployChannel() === 'beta' ? '1' : '0'),
            // Shared comment rendering must use the main site's resource prefix.
            __ASSETS_HOST: JSON.stringify(assetsHost),
            ...(command === 'build'
                ? {
                      'import.meta.env.VITE_AUTH_BASE': JSON.stringify(
                          process.env.VITE_AUTH_BASE ||
                              (target === 'oss'
                                  ? 'https://api.opendfieldmap.cn'
                                  : 'https://api.opendfieldmap.org'),
                      ),
                  }
                : {}),
        },
        server: {
            port: Number(process.env.USER_HUB_DEV_PORT || 5175),
            strictPort: true,
            fs: { allow: [resolve(import.meta.dirname, '../..')] },
        },
        build: {
            reportCompressedSize: false,
            outDir: resolve(import.meta.dirname, `../../dist/apps/${target === 'r2' ? 'org' : 'cn'}-${getDeployChannel()}/me`),
            emptyOutDir: true,
            assetsDir: 'assets',
            rollupOptions: {
                output: {
                    entryFileNames: 'assets/user-hub-[hash].js',
                    chunkFileNames: 'assets/user-hub-[name]-[hash].js',
                    assetFileNames(assetInfo) {
                        const sourceNames = [
                            ...(assetInfo.originalFileNames || []),
                            ...(assetInfo.names || []),
                            assetInfo.name,
                        ]
                            .filter(Boolean)
                            .map((value) => String(value).replace(/\\/g, '/'));
                        const fontSource = sourceNames.find(
                            (value) =>
                                /\.(?:woff2?|otf|ttf)$/i.test(value) &&
                                value.includes('/assets/fonts/'),
                        );
                        const family = fontSource?.match(
                            /\/assets\/fonts\/([^/]+)\//,
                        )?.[1];
                        return family
                            ? `assets/fonts/${family}/[name]-[hash][extname]`
                            : 'assets/user-hub-[name]-[hash][extname]';
                    },
                },
            },
        },
    } satisfies UserConfig;
});
