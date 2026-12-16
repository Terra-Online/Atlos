import fs from 'node:fs/promises';
import path from 'node:path';
import { loadValidatedMarkers } from './validate-marker-overrides.mjs';
import { buildMarkerLookup } from './build-marker-lookup.mjs';
import { currentVersion, previousVersion, versionAdditions } from './build-marker-version-new.mjs';
import { writeGeneratedText } from './lib/generated-text.mjs';
import { deduplicateMarkersByPositionAndType } from '../src/data/marker/deduplication.js';
import { decodeLookup, encodeLookup } from '../src/data/marker/lookupCodec.mjs';

const { shards, markers, document, typeMap, subregionIds } = await loadValidatedMarkers();
const sourceById = new Map(shards.flatMap(({ subregionId, pointIds }) => pointIds.map(id => [id, subregionId])));
for (const entry of document) {
    if (entry.op === 'add') sourceById.set(String(entry.id), entry.subregId);
    if (entry.op === 'delete') sourceById.delete(String(entry.id));
}

// Share links address every effective ID. Progress and sidebar totals instead
// count the same first visible representative at each typed 3D position.
const visible = deduplicateMarkersByPositionAndType(markers);
const lookup = buildMarkerLookup(markers, sourceById, typeMap, visible);
const encoded = encodeLookup(lookup);
if (JSON.stringify(decodeLookup(encoded)) !== JSON.stringify(lookup))
    throw new Error('Marker lookup did not round-trip losslessly.');

const ids = new Set([...shards.map(shard => shard.subregionId), ...subregionIds]);
const subregion = Object.fromEntries([...ids].map(id => [id, {}]));
for (const { subregId, type } of visible) {
    if (!Object.hasOwn(typeMap, type)) continue;
    const counts = subregion[subregId] ??= {};
    counts[type] = (counts[type] ?? 0) + 1;
}
const stats = { subregion, additions: versionAdditions(markers, typeMap) };
const check = process.argv.includes('--check');
for (const [name, data, indent] of [['stats', stats, 2], ['lookup', encoded]]) {
    const file = path.resolve('src/data/marker', name + '.json');
    const text = JSON.stringify(data, null, indent) + '\n';
    if (check) {
        if (await fs.readFile(file, 'utf8') !== text)
            throw new Error('Stale marker ' + name + '. Run pnpm data markers.');
    } else await writeGeneratedText(file, text);
}

// Only the explicit comparison command exports a candidate for the next
// baseline. Normal builds never depend on mutable local history.
if (!check && process.argv.includes('--snapshot')) {
    const dir = path.resolve('scripts/logs/marker-version-new');
    const rows = markers.map(({ id, type }) => [id, type]).sort(([a], [b]) => a.localeCompare(b));
    const report = {
        from: previousVersion,
        to: [currentVersion, rows.length],
        types: Object.entries(stats.additions).map(([type, ids]) => [type, ...ids, ids.length]),
    };
    await writeGeneratedText(path.resolve('src/data/marker/diff.generated.json'),
        JSON.stringify(report, null, 2) + '\n');
    await fs.mkdir(dir, { recursive: true });
    await writeGeneratedText(path.join(dir, currentVersion + '.snapshot.json'),
        JSON.stringify({ version: currentVersion, source: 'current', markers: rows }, null, 2) + '\n');
}
console.log('[markers]', markers.length, 'effective points,', visible.length, 'representatives');
