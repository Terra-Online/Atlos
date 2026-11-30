import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function shardRevision(docsDir, file) {
    try {
        return createHash('sha256').update(readFileSync(resolve(docsDir, file))).digest('hex').slice(0, 16);
    } catch {
        return undefined;
    }
}

export function getSearchDocVersions(docsDir) {
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(resolve(docsDir, 'index.json'), 'utf8'));
    } catch {
        return {};
    }
    const versions = {};
    const locales = Array.isArray(manifest?.locales) ? manifest.locales : [];
    for (const entry of locales) {
        if (typeof entry?.locale !== 'string') continue;
        const v2 = entry.v2;
        if (typeof v2?.file === 'string' && typeof v2.revision === 'string' &&
            shardRevision(docsDir, v2.file) === v2.revision) {
            versions[entry.locale] = { file: v2.file, revision: v2.revision };
            continue;
        }
        if (typeof entry.file !== 'string') continue;
        const revision = shardRevision(docsDir, entry.file) ?? entry.revision;
        if (typeof revision === 'string' && revision) versions[entry.locale] = { file: entry.file, revision };
    }
    return versions;
}
