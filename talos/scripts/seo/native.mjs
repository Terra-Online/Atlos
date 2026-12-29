import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT } from './config.mjs';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const source = new URL('./native/frame.cc', import.meta.url);
let ready;

// This accelerator is local to the build host. Other installations can render
// the same frames with the project's existing Sharp dependency.
export function nativeRenderer() {
  return ready ??= load();
}

async function load() {
  if (process.env.SEO_OG_NATIVE === '0' || !['darwin', 'linux'].includes(process.platform)) return null;
  const prefixes = [...new Set([process.config.variables.node_prefix, path.resolve(path.dirname(process.execPath), '..'),
    ...(process.platform === 'darwin' ? ['/opt/homebrew'] : []), '/usr/local', '/usr'].filter(Boolean))];
  const includes = prefixes.map(prefix => path.join(prefix, 'include'));
  const header = async (name, dirs) => {
    for (const dir of dirs) {
      try { await fs.access(path.join(dir, name)); return dir; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
  let temporary;
  try {
    const [node, jpeg, webp] = await Promise.all([header('node_api.h', includes.map(dir => path.join(dir, 'node'))),
      header('jpeglib.h', includes), header('webp/decode.h', includes)]);
    if (!node || !jpeg || !webp) return null;
    const hash = createHash('sha256').update(await fs.readFile(source)).update(await fs.readFile(new URL(import.meta.url)))
      .update(process.versions.modules).digest('hex').slice(0, 20);
    const dir = path.join(ROOT, '.cache/seo/native');
    const binary = path.join(dir, `frame-${process.platform}-${process.arch}-${hash}.node`);
    try { require(binary); return binary; } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_DLOPEN_FAILED') throw error;
    }
    await fs.mkdir(dir, { recursive: true });
    temporary = binary + '.' + randomUUID() + '.tmp';
    const libraries = [...new Set([jpeg, webp].map(dir => path.resolve(dir, '../lib')))];
    await run(process.env.CXX || 'c++', ['-std=c++17', '-O3', '-fPIC', '-shared',
      ...(process.platform === 'darwin' ? ['-undefined', 'dynamic_lookup'] : []),
      ...[node, jpeg, webp].map(dir => '-I' + dir), path.join(ROOT, 'scripts/seo/native/frame.cc'),
      ...libraries.map(dir => '-L' + dir), '-ljpeg', '-lwebp', '-o', temporary], { timeout: 30000 });
    await fs.rename(temporary, binary);
    require(binary);
    return binary;
  } catch (error) {
    console.warn('[seo] using Sharp frame workers:', error.message.split('\n')[0]);
    return null;
  } finally {
    if (temporary) await fs.rm(temporary, { force: true });
  }
}
