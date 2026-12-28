import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { verifyArtifact } from './release-artifact.mjs';
import { isExcludedClipDir } from './tile-index.js';
import { stageCleanTileManifests } from './lib/tile-manifest-archive.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: { target: { type: 'string' }, channel: { type: 'string' }, 'skip-build': { type: 'boolean' },
    'dist-dir': { type: 'string' }, 'output-dir': { type: 'string' }, 'skip-intel': { type: 'boolean' }, help: { type: 'boolean' } },
});
if (values.help) {
  console.log('Usage: package-dist.mjs --target cn|org --channel prod|beta [--skip-build] [--dist-dir PATH] [--output-dir PATH]');
  process.exit(0);
}
const target = (values.target || 'org').toLowerCase();
const channel = (values.channel || process.env.DEPLOY_CHANNEL || 'prod').toLowerCase();
const skipBuild = !!values['skip-build'];
const outputDirArg = values['output-dir'] || path.resolve(ROOT, 'release-artifacts');
const outputDir = path.resolve(ROOT, outputDirArg);
const defaultDistDir = target === 'org' ? 'dist/r2' : 'dist/oss';
const distDirArg = values['dist-dir'] || process.env.DIST_DIR || defaultDistDir;

if (!['cn', 'org'].includes(target)) {
  throw new Error(`Unsupported --target: ${target}. Use cn or org.`);
}

if (!['beta', 'prod'].includes(channel)) {
  throw new Error(`Unsupported --channel: ${channel}. Use beta or prod.`);
}

const run = (command, commandArgs = [], options = {}) => {
  console.log(`\n> ${[command, ...commandArgs].join(' ')}`);
  execFileSync(command, commandArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    ...options,
  });
};

const formatTimestamp = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
};

const excludedClips = async (distDir) => {
  const clipsDir = path.resolve(distDir, 'clips');
  const removed = {
    removedClipDirs: [],
    removedLooseFiles: [],
    removedScripts: [],
  };

  if (!(await fs.pathExists(clipsDir))) {
    return removed;
  }

  const scriptExts = new Set(['.py', '.sh', '.js', '.mjs', '.ts', '.bash', '.zsh']);

  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.DS_Store') continue;
      const fullPath = path.resolve(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (!scriptExts.has(ext)) continue;

      removed.removedScripts.push(path.relative(distDir, fullPath).replace(/\\/g, '/'));
    }
  };

  const clipEntries = await fs.readdir(clipsDir, { withFileTypes: true });
  for (const entry of clipEntries) {
    if (entry.name === '.DS_Store') continue;
    const fullPath = path.resolve(clipsDir, entry.name);
    const relative = path.relative(distDir, fullPath).replace(/\\/g, '/');
    if (!entry.isDirectory()) removed.removedLooseFiles.push(relative);
    else if (isExcludedClipDir(entry.name)) removed.removedClipDirs.push(relative);
    else await walk(fullPath);
  }
  return removed;
};

const zipPathPattern = (file) => 'dist/' + file.replace(/[\\*?[\]]/g, '\\$&');

async function zipArtifact(distDir, zipPath, prune) {
  const workRoot = path.resolve(ROOT, '.release-work');
  await fs.ensureDir(workRoot);
  const workDir = await fs.mkdtemp(path.join(workRoot, 'archive-'));
  const archive = path.join(workDir, 'artifact.zip');
  try {
    const overlay = path.join(workDir, 'overlay');
    const replacements = await stageCleanTileManifests(distDir, overlay, 'dist/');
    // Keep the dist/ archive prefix without copying or editing the build.
    await fs.symlink(distDir, path.join(workDir, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
    const excludes = [
      '*/.DS_Store', '*/.DS_Store/*', ...replacements,
      ...prune.removedClipDirs.flatMap((file) => {
        const dir = zipPathPattern(file);
        return [`${dir}/`, `${dir}/*`];
      }),
      ...[...prune.removedLooseFiles, ...prune.removedScripts].map(zipPathPattern),
    ];
    execFileSync('zip', ['-1qr', archive, 'dist', '-x', ...excludes], {
      cwd: workDir,
      stdio: 'inherit',
    });
    if (replacements.length)
      execFileSync('zip', ['-q', archive, ...replacements], { cwd: overlay, stdio: 'inherit' });
    await fs.move(archive, zipPath);
  } finally {
    await fs.remove(workDir);
  }
}

const sha256File = async (filePath) => {
  const hasher = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  return new Promise((resolve, reject) => {
    stream.on('data', (chunk) => hasher.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hasher.digest('hex')));
  });
};

const build = () => {
  if (skipBuild) {
    console.log('Skipping build because --skip-build was provided.');
    return;
  }

  run(process.execPath, ['scripts/tasks.mjs', 'build', '--target', target,
    '--channel', channel, '--dist-dir', path.resolve(ROOT, distDirArg), ...(values['skip-intel'] ? ['--skip-intel'] : [])]);
};

const packageDist = async () => {
  const distDir = path.resolve(ROOT, distDirArg);
  const info = await verifyArtifact(distDir, { channel, skipIntel: !!values['skip-intel'] }, target);
  if (info.tileDigest) throw new Error('Offline archives require a full build. Run pnpm package without --skip-build.');

  const pruneReport = await excludedClips(distDir);

  await fs.ensureDir(outputDir);
  const timestamp = formatTimestamp();
  const sha = info.source.slice(0, 12);
  const artifactBase = `dist-${target}-${channel}-${timestamp}-${sha}`;
  const zipPath = path.resolve(outputDir, `${artifactBase}.zip`);

  await zipArtifact(distDir, zipPath, pruneReport);

  const digest = await sha256File(zipPath);
  const checksumPath = `${zipPath}.sha256`;
  await fs.writeFile(checksumPath, `${digest}  ${path.basename(zipPath)}\n`, 'utf8');

  const metadata = {
    target,
    channel,
    gitSha: sha,
    sourceDirty: info.sourceDirty,
    timestamp,
    artifact: path.basename(zipPath),
    checksum: digest,
    prune: {
      removedClipDirCount: pruneReport.removedClipDirs.length,
      removedClipDirs: pruneReport.removedClipDirs,
      removedLooseFileCount: pruneReport.removedLooseFiles.length,
      removedLooseFiles: pruneReport.removedLooseFiles,
      removedScriptCount: pruneReport.removedScripts.length,
      removedScripts: pruneReport.removedScripts,
    },
  };

  const metadataPath = path.resolve(outputDir, `${artifactBase}.json`);
  await fs.writeJson(metadataPath, metadata, { spaces: 2 });

  console.log('\nPackaging completed.');
  console.log(`artifact: ${zipPath}`);
  console.log(`checksum: ${checksumPath}`);
  console.log(`metadata: ${metadataPath}`);
};

build();
await packageDist();
