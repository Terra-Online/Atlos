import fs from 'fs-extra';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { joinCdnPath } from './release-channel.js';
import { pagesConfig } from './pages-config.mjs';
import { buildCoreSitemap, buildLlms, buildRobots } from './seo/site-documents.mjs';
import { readRegionArtifact } from './seo/region-artifact.mjs';
import { regionPagePath } from '../src/services/routing/regionRoutes.js';
import { verifyArtifact, verifyOutput } from './release-artifact.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: { target: { type: 'string' }, channel: { type: 'string' }, 'skip-intel': { type: 'boolean' },
    'dist-dir': { type: 'string' }, 'output-dir': { type: 'string' }, project: { type: 'string' },
    branch: { type: 'string' }, 'custom-domain': { type: 'string' }, help: { type: 'boolean' } },
});
if (values.help) {
  console.log('Usage: package-pages.mjs --target org --channel prod|beta [--dist-dir PATH] [--output-dir PATH] [--skip-intel]');
  process.exit(0);
}
const shouldSkipIntel = !!values['skip-intel'];
const target = (values.target || 'org').toLowerCase();
const channel = (values.channel || process.env.DEPLOY_CHANNEL || 'prod').toLowerCase();
const outputDirArg = values['output-dir'] || path.resolve(ROOT, '.pages-dist', `${target}-${channel}`);
const distDirArg = values['dist-dir'] || process.env.DIST_DIR || path.resolve(ROOT, 'dist/r2');

if (target !== 'org') {
  throw new Error(`Unsupported Pages target: ${target}. Only org is configured.`);
}

if (!['beta', 'prod'].includes(channel)) {
  throw new Error(`Unsupported Pages channel: ${channel}. Use beta or prod.`);
}

const defaults = pagesConfig[channel];
const project = values.project || defaults.project;
const branch = values.branch || defaults.branch;
const customDomain = values['custom-domain'] || defaults.customDomain;

const distDir = path.resolve(ROOT, distDirArg);
const outputDir = path.resolve(ROOT, outputDirArg);
const seoPointsDir = path.resolve(distDir, 'seo/points/r2');
const association = '.well-known/apple-app-site-association';
const excludeFinderMetadata = (file) => path.basename(file) !== '.DS_Store';
const tokenPattern = /^[0-9a-zA-Z]{7}\.html$/;

const copyIfExists = async (relativePath) => {
  const source = path.resolve(distDir, relativePath);
  if (!(await fs.pathExists(source))) return false;
  await fs.copy(source, path.resolve(outputDir, relativePath));
  return true;
};

const rootFileNames = async () => {
  const entries = await fs.readdir(distDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((file) => {
      if (file === 'index.html') return true;
      if (file === 'manifest.json') return true;
      if (file === 'og_preview.jpg') return true;
      if (file === 'robots.txt') return true;
      if (file === 'llms.txt') return channel === 'prod';
      if (/^sitemap.*\.xml$/i.test(file)) return channel === 'prod' && !shouldSkipIntel;
      if (/^favicon/i.test(file)) return true;
      if (/^apple-touch-icon/i.test(file)) return true;
      if (/^web-app-manifest-/i.test(file)) return true;
      return false;
    });
};

const copyRootFiles = async ({ catalog, pages }) => {
  const files = await rootFileNames();
  await Promise.all(files.map(copyIfExists));
  if (catalog) {
    await fs.writeJson(path.join(outputDir, 'region-cards.json'), {
      ...catalog, regionPages: pages.map(({ code }) => code),
    });
  }
  if (channel === 'beta') {
    await fs.writeFile(path.resolve(outputDir, 'robots.txt'), buildRobots());
  } else if (shouldSkipIntel) {
    // Packaging can omit Intel even when it was part of the source artifact.
    const siteUrl = `https://${customDomain}`;
    await fs.writeFile(path.resolve(outputDir, 'robots.txt'), buildRobots(siteUrl));
    await fs.writeFile(path.resolve(outputDir, 'sitemap.xml'), buildCoreSitemap(siteUrl, false, pages));
    if (files.includes('llms.txt'))
      await fs.writeFile(path.resolve(outputDir, 'llms.txt'), buildLlms(siteUrl, false, pages));
  }
  // Only copy the SPA entry; satellite imagery stays on the resource CDN.
  await fs.copy(path.resolve(distDir, 'satellite/index.html'), path.resolve(outputDir, 'satellite/index.html'));
  return files.length;
};

const copyRegionPages = async (pages) => {
  for (const { file } of pages) {
    const source = path.join(distDir, file);
    const destination = path.join(outputDir, file);
    if (shouldSkipIntel) {
      const html = await fs.readFile(source, 'utf8');
      await fs.outputFile(destination, html.replace(/<span data-region-intel>[^]*?<\/span>/g, ''));
    } else await fs.copy(source, destination);
  }
  return pages.length;
};

const copySeoPointAliases = async () => {
  if (!(await fs.pathExists(seoPointsDir))) {
    throw new Error(`${path.relative(ROOT, seoPointsDir)}/ does not exist. Run node scripts/tasks.mjs build --target org first.`);
  }

  const files = (await fs.readdir(seoPointsDir))
    .filter((file) => tokenPattern.test(file))
    .sort();

  for (let index = 0; index < files.length; index += 32) {
    await Promise.all(files.slice(index, index + 32).map(async (file) => {
      const destination = path.resolve(outputDir, path.basename(file, '.html'));
      await fs.ensureDir(destination);
      await fs.copyFile(path.resolve(seoPointsDir, file), path.join(destination, 'index.html'));
    }));
  }

  return files.length;
};

const copyIntelApp = async () => {
  const source = path.resolve(distDir, 'intel');
  if (!(await fs.pathExists(path.resolve(source, 'index.html')))) {
    throw new Error(`${path.relative(ROOT, source)}/index.html does not exist. Run the Intel R2 build first.`);
  }
  await fs.copy(source, path.resolve(outputDir, 'intel'), { filter: excludeFinderMetadata });
};

const copyUserHubApp = async () => {
  const source = path.resolve(distDir, 'me');
  if (!(await fs.pathExists(path.resolve(source, 'index.html')))) {
    throw new Error(`${path.relative(ROOT, source)}/index.html does not exist. Run the user hub build first.`);
  }
  await fs.copy(source, path.resolve(outputDir, 'me'), { filter: excludeFinderMetadata });
};

const writePagesConfigFiles = async (legacyRegionBase, pages, hasAssociation) => {
  // Pages rejects wildcard rewrites to index.html as potential redirect loops.
  // Rewrite to the app directory, keeping its assets ahead of the SPA fallback.
  // Unmatched main-site paths use Pages' built-in root SPA fallback.
  const apps = shouldSkipIntel ? ['me'] : ['me', 'intel'];
  for (const app of [...apps, 'layer']) {
    // Nested custom 404s keep missing app assets out of the SPA fallback.
    await fs.writeFile(path.join(outputDir, app, 'assets/404.html'), '<!doctype html><title>Not found</title>Not found\n');
  }
  const redirects = [
    'https://satellite.opendfieldmap.org/ /satellite/ 302',
    '/satellite /satellite/ 302',
    '/layer /layer/ 302',
    ...pages.map(({ code }) => {
      const url = regionPagePath(code);
      return `${url.slice(0, -1)} ${url} 301`;
    }),
    ...(legacyRegionBase ? [`/layer/regions/* ${legacyRegionBase}/:splat 302`] : []),
    ...apps.flatMap((app) => [
      `/${app} /${app}/ 302`,
      `/${app}/assets/* /${app}/assets/:splat 200`,
      `/${app}/* /${app}/ 200`,
    ]),
  ].join('\n') + '\n';
  const appHeaders = apps.flatMap((app) => [
    `/${app}/index.html`,
    '  Cache-Control: no-cache, no-store, must-revalidate',
    '',
    `/${app}/assets/*`,
    '  Vary: Accept-Encoding',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    `/${app}/assets/404.html`,
    '  ! Cache-Control',
    '  Cache-Control: no-store',
    '',
  ]);
  await fs.writeFile(
    path.resolve(outputDir, '_redirects'),
    redirects,
    'utf8',
  );
  // The region rewriter only needs the map shells. Leaving it off hashed
  // assets and point pages keeps those responses on the static path.
  await fs.writeJson(path.resolve(outputDir, '_routes.json'), {
    version: 1,
    include: [
      '/',
      '/index.html',
      '/satellite',
      '/satellite/',
      '/satellite/index.html',
      '/layer',
      '/layer/',
      '/layer/index.html',
      '/r/*',
      ...(hasAssociation ? ['/' + association] : []),
    ],
    exclude: [],
  });

  await fs.writeFile(
    path.resolve(outputDir, '_headers'),
    [
      ...(channel === 'beta' ? ['/*', '  X-Robots-Tag: noindex', ''] : []),
      '/',
      '  Cache-Control: no-cache, no-store, must-revalidate',
      '',
      '/*.html',
      '  Cache-Control: no-cache, no-store, must-revalidate',
      '',
      ...appHeaders,
      '/layer/assets/*',
      '  Vary: Accept-Encoding',
      '  Cache-Control: public, max-age=31536000, immutable',
      '',
      '/layer/assets/404.html',
      '  ! Cache-Control',
      '  Cache-Control: no-store',
      '',
      '/layer/regions/*.json',
      '  Cache-Control: no-cache, no-store, must-revalidate',
      '',
      '/*/',
      '  Cache-Control: no-cache, no-store, must-revalidate',
      '',
      '/sitemap*.xml',
      '  Cache-Control: no-cache, no-store, must-revalidate',
      '',
      '/robots.txt',
      '  Cache-Control: no-cache, no-store, must-revalidate',
      '',
      '/region-cards.json',
      '  Cache-Control: no-store',
      '',
      '/llms.txt',
      '  Cache-Control: no-cache, no-store, must-revalidate',
      '',
      '/manifest.json',
      '  Cache-Control: public, max-age=3600',
      '',
      '/og_preview.jpg',
      '  Cache-Control: public, max-age=3600',
      '',
      '/favicon*',
      '  Cache-Control: public, max-age=3600',
      '',
      '/apple-touch-icon*',
      '  Cache-Control: public, max-age=3600',
      '',
      '/web-app-manifest-*',
      '  Cache-Control: public, max-age=3600',
      '',
    ].join('\n'),
    'utf8',
  );
};

// Validate the whole site before replacing a previous Pages package.
const info = await verifyArtifact(distDir, { channel, skipIntel: shouldSkipIntel }, target);
await fs.access(path.resolve(distDir, 'satellite/index.html'));
await verifyOutput(ROOT, outputDir, 'pages');
const relativeOutput = path.relative(distDir, outputDir);
const relativeSource = path.relative(outputDir, distDir);
const isWithin = (relative) => relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
if (isWithin(relativeOutput) || isWithin(relativeSource)) {
  throw new Error('Pages output and source directories must not overlap.');
}

const regionArtifact = await readRegionArtifact(distDir, channel);
const hasAssociation = info.appLinks === true && channel === 'prod' && customDomain === pagesConfig.prod.customDomain;
if (hasAssociation) await fs.access(path.join(distDir, association));
await fs.emptyDir(outputDir);

const rootCount = await copyRootFiles(regionArtifact);
if (hasAssociation) await fs.copy(path.join(distDir, association), path.join(outputDir, association));
const regionCount = await copyRegionPages(regionArtifact.pages);
const pointCount = await copySeoPointAliases();
await copyUserHubApp();
// Diorama assets and geometry are served from R2. Some meshes exceed the Pages size limit.
const layersDir = path.resolve(distDir, 'layer');
const regionsDir = path.join(layersDir, 'regions');
// Old tabs request the original URLs. Those JSON objects remain at the original R2 keys.
const pinnedRegions = !info.sourceOnly && !(await fs.pathExists(path.join(regionsDir, 'index.json')));
const regionBase = pinnedRegions ? joinCdnPath(info.resources.assetsHost, 'layer/regions') : undefined;
const sameOriginRegions = new URL('/layer/regions', `https://${customDomain}`);
const redirectRegions = regionBase && new URL(regionBase, sameOriginRegions).href !== sameOriginRegions.href ? regionBase : undefined;
const dialDir = path.join(layersDir, 'dial');
await fs.copy(layersDir, path.resolve(outputDir, 'layer'), {
  filter: async (file) => {
    if (!excludeFinderMetadata(file)) return false;
    const parent = path.dirname(file);
    if (redirectRegions && file === regionsDir) return false;
    if (parent === regionsDir && path.extname(file) === '.bin') return false;
    // An archived release with a standalone document still needs its same-origin runtime.
    if (parent === dialDir && /^[a-f0-9]{16}$/.test(path.basename(file))) {
      return fs.pathExists(path.join(file, 'index.html'));
    }
    return true;
  },
});
if (!shouldSkipIntel) await copyIntelApp();
await writePagesConfigFiles(redirectRegions, regionArtifact.pages, hasAssociation);
await fs.writeJson(path.join(outputDir, '.atlos-pages.json'), { target, channel });

console.log('[package-pages] completed.');
console.log(`project: ${project}`);
console.log(`target: ${target}`);
console.log(`channel: ${channel}`);
console.log(`branch: ${branch}`);
console.log(`custom domain: ${customDomain}`);
console.log(`output: ${path.relative(ROOT, outputDir)}`);
console.log(`dist: ${path.relative(ROOT, distDir)}`);
console.log(`root files: ${rootCount}`);
console.log(`region pages: ${regionCount}`);
console.log(`seo point pages: ${pointCount}`);
console.log(`intel: ${shouldSkipIntel ? 'skipped' : 'included'}`);
console.log('user hub: included');
