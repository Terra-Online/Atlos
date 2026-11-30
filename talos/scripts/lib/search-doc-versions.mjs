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
    const versions = [];
    const locales = Array.isArray(manifest?.locales) ? manifest.locales : [];
    for (const entry of locales) {
        if (typeof entry?.locale !== 'string' || entry.format !== 'columnar' || entry.version !== 2) continue;
        const { file, revision } = entry;
        if (typeof file === 'string' && /^v2\/[a-z]{2,3}-[A-Z]{2}\.json$/.test(file) &&
            typeof revision === 'string' && shardRevision(docsDir, file) === revision) {
            versions.push([entry.locale, { file, revision }]);
        }
    }
    return Object.fromEntries(versions);
}
