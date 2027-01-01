import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { artifact, checksum, hash, verifyFiles, type Artifact } from '3d-data-builder';
import type { Client } from '3d-data-builder/client';
import { GiB } from '3d-data-builder/client/storage';
import { validateManifest, WEB_FEATURES } from '@endfield/noclip-format/manifest';
import { isCatalog, type Catalog } from '@endfield/noclip-format/oem';

const identifier = /^[a-f0-9]{16}$/;

// A new release may hard-link entire archives without touching their members.
// Check previously published inputs before their bytes can acquire a new receipt.
export async function verifyInputs(...sources: Artifact[]) {
  for (const source of sources)
    if (source.hit) await verifyFiles(source.directory, source.receipt.files, true);
}

export function releasePath(a: Artifact) {
  const entries = a.receipt.files.filter((f) =>
    /^releases\/[a-f0-9]{16}\/index\.json$/.test(f.name),
  );
  if (entries.length !== 1) throw Error('Expected exactly one World release');
  return dirname(join(a.directory, entries[0].name));
}

export async function releaseIn(directory: string) {
  const names = (await readdir(directory)).filter((x) => identifier.test(x));
  if (names.length !== 1) throw Error('Expected one finished release in ' + directory);
  return join(directory, names[0]);
}

export async function catalogAt(path: string, client?: Client) {
  const c: unknown = JSON.parse(await readFile(join(path, 'index.json'), 'utf8'));
  if (!isCatalog(c) || c.release !== basename(path) || !identifier.test(c.release))
    throw Error('Invalid or misplaced World catalog');
  if (
    client &&
    (c.source.buildGuid !== client.source.buildGuid ||
      c.source.contentHash !== client.source.contentHash)
  )
    throw Error('World catalog does not match the selected client');
  return c;
}

export async function checkNative(dir: string, scene: string, client: Client) {
  const { PackedPackage } = await import('3d-data-builder/packer/pipeline/read-package');
  await using pkg = await PackedPackage.open(dir);
  const core = validateManifest(pkg.manifest, WEB_FEATURES);
  if (
    core.scene.id !== scene ||
    core.subset !== null ||
    core.source.buildGuid !== client.source.buildGuid ||
    core.source.contentHash !== client.source.contentHash
  )
    throw Error('Partial or mismatched package ' + scene);
  const archives = new Set(core.archives.map((a) => a.name));
  if (!archives.has('core.czar') || archives.size !== core.archives.length)
    throw Error('Missing or duplicate package archives in ' + scene);
  for (const a of core.archives) {
    if (a.name.split('/').some((p) => !p || p === '.' || p === '..' || p.includes('\\')))
      throw Error('Invalid package member ' + a.name);
    const file = await lstat(join(dir, a.name));
    if (!file.isFile() || (a.role !== 'core' && file.size !== a.size))
      throw Error('Missing or truncated archive ' + a.name);
  }
  const geom = await pkg.geometries();
  for (let i = 0; i < geom.count; i++)
    if (geom.entry(i).status === 'pending') throw Error('Pending geometry in ' + scene);
  if ((await pkg.materials()).entries.some((m) => m.status === 'pending'))
    throw Error('Pending materials in ' + scene);
  return core;
}

// External inputs are allowed to change independently. Pin actual bytes and verify
// again after cloning. Only links between two immutable Store outputs are shared.
export async function snapshot(root: string, dir: string, include?: readonly string[]) {
  const rows: { name: string; size: number; sha256: string }[] = [];
  const dev = (await stat(root)).dev;
  let copyBytes = 0;
  const paths = new Set(include);
  const parents = new Set<string>();
  for (const file of paths) {
    if (file.split('/').some((s) => !s || s === '.' || s === '..' || s.includes('\\')))
      throw Error('Invalid input path ' + file);
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1))
      parents.add(file.slice(0, i));
  }
  async function visit(sub: string) {
    const at = join(dir, sub);
    const info = await lstat(at);
    if (info.isDirectory()) {
      for (const f of (await readdir(at)).sort()) {
        if (f === '.DS_Store') continue;
        const rel = sub ? sub + '/' + f : f;
        if (include && !paths.has(rel) && !parents.has(rel)) continue;
        await visit(rel);
      }
    } else if (info.isFile() && sub) {
      if (info.dev !== dev) copyBytes += info.size;
      rows.push({ name: sub, size: info.size, sha256: await checksum(at) });
    } else throw Error('Expected regular file or directory at ' + at);
  }
  await visit('');
  if (
    !rows.length ||
    (include && (rows.length !== paths.size || rows.some((r) => !paths.has(r.name))))
  )
    throw Error('Missing input members in ' + dir);
  return {
    digest: hash(rows),
    bytes: rows.reduce((sum, r) => sum + r.size, 0),
    copyBytes,
    async copy(to: string) {
      for (const row of rows) {
        const file = join(to, row.name);
        await mkdir(dirname(file), { recursive: true });
        await copyFile(
          join(dir, row.name),
          file,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
        if ((await checksum(file)) !== row.sha256)
          throw Error('External input changed during import ' + row.name);
      }
    },
  };
}

export async function importPack(root: string, client: Client, scene: string, packages: string) {
  const dir = join(packages, scene);
  const core = await checkNative(dir, scene, client);
  const files = await snapshot(
    root,
    dir,
    core.archives.map((a) => a.name),
  );
  return artifact({
    name: 'pack',
    version: 1,
    budget: files.bytes,
    inputs: { client: client.identity, scene, full: true, imported: files.digest },
    provenance: () => ({ generation: core.generation, crossVolumeBytes: files.copyBytes }),
    async run(_, out) {
      const dest = join(out, 'packages', scene);
      await files.copy(dest);
      await checkNative(dest, scene, client);
    },
  });
}

export function checkScenes(c: Catalog, scenes: string[]) {
  if (
    scenes.length !== Object.keys(c.packages).length ||
    scenes.some((scene) => !Object.hasOwn(c.packages, scene))
  )
    throw Error('Wrong release coverage, expected ' + scenes.join(', '));
}

export async function verifyRelease(dir: string, client: Client, scenes: string[], kind: string) {
  const c = await catalogAt(dir, client);
  checkScenes(c, scenes);
  for (const scene of scenes)
    if (c.packages[scene].path !== 'packages/' + scene + '/')
      throw Error('Wrong package path ' + scene);
  if (
    !Object.keys(c.pointIndex).length ||
    (c.pointScenes && scenes.some((s) => !Object.values(c.pointScenes!).includes(s)))
  )
    throw Error('Missing indexed points for selected scene');
  if (kind !== 'catalog' && !c.navigation) throw Error('Missing navigation');
  if (
    kind === 'preview' &&
    (!c.pointScenes ||
      c.framing?.version !== 7 ||
      c.framing.profile !== 'completed' ||
      Object.values(c.packages).some((p) => !p.coreSha256 || !p.bootSha256))
  )
    throw Error('Expected a complete v7 preview');
  const { checkRelease } = await import('3d-data-builder/packer/commands/oem-check');
  return checkRelease(dir);
}

export async function importRelease(root: string, client: Client, dir: string, c: Catalog) {
  const kind = c.framing ? 'preview' : c.navigation ? 'navigation' : 'catalog';
  const scenes = Object.keys(c.packages).sort();
  const files = await snapshot(root, dir);
  return artifact({
    name: kind,
    version: 1,
    budget: files.bytes + GiB / 8,
    inputs: { client: client.identity, scenes, imported: files.digest },
    provenance: () => ({ release: c.release, crossVolumeBytes: files.copyBytes }),
    async run(_, out) {
      const target = join(out, 'releases', c.release);
      await files.copy(target);
      for (const scene of scenes)
        await checkNative(join(target, c.packages[scene].path), scene, client);
      await verifyRelease(target, client, scenes, kind);
    },
  });
}
