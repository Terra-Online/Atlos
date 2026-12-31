import { available, type clean, inventory, reserve } from '#@/src/cache.ts';
import { clients, describe } from '#@/src/client.ts';

export async function status(root: string) {
  return {
    root,
    clients: (await clients(root)).map(describe),
    objects: await inventory(root),
    availableBytes: await available(root),
    reservedBytes: reserve(),
  };
}

export function size(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${Number(bytes.toFixed(2))} ${units[unit]}`;
}

type Entry = Awaited<ReturnType<typeof inventory>>[number];
const unmeasured = (item: Entry) => item.kind === 'staging' || item.kind === 'unverified';
function list(lines: string[], items: Entry[]) {
  lines.push('  Scene   Data              Size  Key prefix');
  for (const item of items.toSorted(
    (a, b) =>
      String(a.inputs?.scene).localeCompare(String(b.inputs?.scene)) ||
      a.kind.localeCompare(b.kind),
  )) {
    const scene = String(item.inputs?.scene ?? '-').padEnd(7);
    const bytes = unmeasured(item) ? 'unknown' : size(item.bytes);
    const key = item.key.length > 12 ? item.key.slice(0, 12) + '…' : item.key;
    const note = item.protectedBy ? `  ${item.protectedBy}` : item.selected ? '  Selected' : '';
    lines.push(`  ${scene} ${item.kind.padEnd(10)} ${bytes.padStart(11)}  ${key}${note}`);
  }
}

export function formatStatus(report: Awaited<ReturnType<typeof status>>, clientsOnly = false) {
  const { root, clients, objects, availableBytes, reservedBytes } = report;
  const versions = Map.groupBy(clients, (client) => client.version);
  const entries = Map.groupBy(objects, (item) => item.inputs?.client);
  const total = objects.reduce((sum, item) => sum + item.bytes, 0);
  let usage = size(total);
  if (objects.some(unmeasured)) usage = total ? `at least ${usage}` : 'unknown';
  const lines = [
    `Ganglia Data   ${root}`,
    `Disk           ${size(availableBytes)} free, ${size(reservedBytes)} reserved`,
    `Cache          ${usage}`,
  ];

  if (!clients.length)
    lines.push('', 'No registered clients. Run pnpm client add VERSION --config FILE');
  for (const client of clients) {
    const { platform, version, identity, supported } = client;
    const selector = versions.get(version)?.length === 1 ? version : identity;
    lines.push('', `${platform} ${version}   ${supported ? 'supported' : 'unsupported'}`);
    if (supported) lines.push(`  --game ${selector}`);
    if (clientsOnly) continue;
    const cached = entries.get(identity);
    if (cached) list(lines, cached);
    else lines.push('  No cached scenes');
    entries.delete(identity);
  }
  if (!clientsOnly && entries.size) {
    lines.push('', 'Other cache entries');
    list(lines, [...entries.values()].flat());
  }
  if (clients.length || objects.length)
    lines.push('', 'Run pnpm -s status --json for full build IDs and cache keys.');
  return lines.join('\n');
}

export function formatClean(
  report: Awaited<ReturnType<typeof clean>> & {
    root: string;
    applied: boolean;
    estimatedBytes: number;
    freeChange: number;
  },
) {
  const { objects, protectedItems, applied } = report;
  const lines = [
    `${applied ? 'Cleanup complete' : 'Cleanup preview'}   ${report.root}`,
    '',
    `${applied ? 'Removed' : 'Eligible'}   ${objects.length}   (${size(report.estimatedBytes)} estimated)`,
  ];
  if (objects.length) list(lines, objects);
  if (protectedItems.length) {
    lines.push('', `Protected   ${protectedItems.length}`);
    list(lines, protectedItems);
  }
  if (applied)
    lines.push(
      '',
      `Disk free space change   ${report.freeChange < 0 ? '-' : '+'}${size(Math.abs(report.freeChange))}`,
    );
  else
    lines.push(
      '',
      'No files removed.' + (objects.length ? ' Use --apply to remove eligible entries.' : ''),
    );
  if (!applied && (objects.length || protectedItems.length))
    lines.push('Use pnpm -s clean --dry-run --json for full keys before selecting --key.');
  return lines.join('\n');
}
