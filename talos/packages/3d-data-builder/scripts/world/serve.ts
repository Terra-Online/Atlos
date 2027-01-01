import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, relative } from 'node:path';

import type { open } from '3d-data-builder/world';
import { archiveServer } from '@endfield/noclip-viewer/server';

export async function serve(
  product: Awaited<ReturnType<typeof open>>,
  port: number,
  json: boolean,
) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid local port');
  if (product.target === 'texture') throw Error('Open the texture descriptor directly');
  const delivery = product.target === 'delivery' ? product.delivery : undefined;
  const base = delivery
    ? join(delivery, 'public')
    : join(product.directory, product.target === 'pack' ? 'packages' : 'releases');
  const prefix = product.target === 'pack' ? '/packages' : '/oem';
  const path =
    product.target === 'pack'
      ? '/packages/index.json'
      : prefix + '/' + relative(base, product.entry).split('\\').join('/');
  const files = archiveServer(base, product.target === 'pack');
  const metadata: Record<string, { type: string; encoding?: string }> = delivery
    ? JSON.parse(await readFile(join(delivery, 'plan.json'), 'utf8')).metadata
    : {};
  const server = createServer((req, res) => {
    const url = req.url ?? '';
    if (!url.startsWith(prefix + '/') || !['GET', 'HEAD'].includes(req.method ?? '')) {
      res.writeHead(404).end();
      return;
    }
    req.url = url.slice(prefix.length);
    const name = req.url.slice(1).split('?')[0];
    if (!/^[\w./-]+$/.test(name) || name.split('/').some((p) => !p || p === '.' || p === '..')) {
      res.writeHead(400).end();
      return;
    }
    if (Object.hasOwn(metadata, name)) {
      const { type, encoding } = metadata[name];
      res.setHeader('Content-Type', type);
      if (encoding) res.setHeader('Content-Encoding', encoding);
    }
    files(req, res);
  });
  const closed = once(server, 'close');
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + port + path;
  const world = port === 5199 && prefix === '/oem' ? 'http://127.0.0.1:5176' + path : undefined;
  console.log(
    json
      ? JSON.stringify({ ...product, url, world })
      : [
          'Serving ' + product.target + ' for ' + product.client.version + ' at ' + url,
          ...(world ? ['VITE_WORLD_CATALOG_URL=' + world] : []),
          'Press Ctrl+C to close.',
        ].join('\n'),
  );
  const stop = () => server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    await closed;
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}
