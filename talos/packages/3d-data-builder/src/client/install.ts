import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import { checksum, lease, Store } from '3d-data-builder';
import { z } from 'zod';

import { gameData, register } from './index.ts';
import { rangeCache, reserve } from './storage.ts';

// Select a saved launcher response explicitly. Neither listing nor preparing a
// world makes requests to launcher services or follows a changing "latest".
export async function candidate(file: string) {
  const sha256 = await checksum(file);
  const manifest = z.object({
    proxy_rsps: z
      .array(
        z.object({
          get_latest_game_rsp: z.object({
            version: z.string().regex(/^\d+(?:\.\d+)+$/),
            pkg: z.object({
              packs: z
                .array(
                  z.object({
                    url: z.url({ protocol: /^https$/ }),
                    package_size: z.coerce.number().int().positive(),
                  }),
                )
                .nonempty(),
            }),
          }),
        }),
      )
      .nonempty(),
  });
  try {
    const {
      version,
      pkg: { packs },
    } = manifest.parse(JSON.parse(await readFile(file, 'utf8'))).proxy_rsps[0].get_latest_game_rsp;
    return {
      version,
      sha256,
      parts: packs.length,
      archiveBytes: packs.reduce((s, p) => s + p.package_size, 0),
    };
  } catch {
    throw Error('Invalid launcher response. Supply a local PC package manifest with HTTPS parts.');
  }
}

export async function install(
  root: string,
  version: string,
  config: string,
  links: string,
  sha256: string,
  list: string,
  progress?: (files: number, added: number) => void,
) {
  const selection = await candidate(links);
  if (selection.version !== version || selection.sha256 !== sha256)
    throw Error(
      'Version or launcher response changed. Check pnpm --filter 3d-data-builder ganglia:client versions --links <file>.',
    );
  const dest = dirname(await gameData(config));
  const release = await lease(root, 'write');
  try {
    const cache = await rangeCache(root, sha256);
    const store = new Store(root, { owner: 'game-client', reserveBytes: reserve() });
    const indexBytes = 8 * 1024 ** 2;
    async function download(leases: string[], options: string[]) {
      try {
        const transfer = promisify(execFile)(
          'python3',
          [
            '-u',
            join(import.meta.dirname, '../../../../scripts/noclip-download.py'),
            '--parent',
            String(process.pid),
            ...leases.flatMap((file) => ['--lease', file]),
            '--links',
            links,
            '--manifest-sha256',
            sha256,
            '--cache',
            cache,
            '--file-list',
            list,
            '--out',
            dest,
            '--reserve-bytes',
            String(store.reserveBytes),
            '--index-bytes',
            String(indexBytes),
            ...options,
          ],
          { maxBuffer: 8 * 1024 ** 2 },
        );
        // Only relay completed file counts. The launcher and transport logs
        // can contain private paths and signed download URLs.
        if (progress && transfer.child.stdout) {
          let files = 0,
            added = 0;
          const lines = createInterface({ input: transfer.child.stdout });
          lines.on('line', (line) => {
            const bytes = /\t(\d+) bytes$/.exec(line);
            if (bytes) added += Number(bytes[1]);
            else if (!line.startsWith('already verified: ')) return;
            progress(++files, added);
          });
        }
        return (await transfer).stdout;
      } catch (error) {
        // Transport exceptions may include signed URLs. Only surface local failures.
        const failure = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
        const detail = failure.match(
          /(?:installation exceeds reservation|insufficient space for (?:installation|download cache)|file size or CRC mismatch|refusing to replace mismatched file|unsafe archive path|server did not honor the requested byte range|expected one file, found \d+)/,
        );
        throw Error(
          'Client download failed: ' +
            (detail?.[0] ?? 'check Python 3.10+, network, launcher response and file list') +
            '. Retry with the same manifest to resume.',
        );
      }
    }
    // Only the central directory knows the uncompressed size of the requested files.
    // Admit that read first, then reserve the transfer peak before fetching payloads.
    await store.use(async (session) => {
      const plan = await session.reserve('install', indexBytes, (leases) =>
        download(leases, ['--plan-install']),
      );
      const bytes = z.coerce.number().int().nonnegative().parse(plan.trim());
      await session.reserve('install', bytes, (leases) =>
        download(leases, ['--admitted-bytes', String(bytes)]),
      );
    });
  } finally {
    release();
  }
  return register(root, version, config);
}
