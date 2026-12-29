import fs from 'node:fs/promises';
import path from 'node:path';

// Archives can be republished from an older build. Replace only the affected
// manifest copies, not the source artifact or its rollback tile coverage.
export async function stageCleanTileManifests(distDir, overlay, prefix = '') {
    const replacements = [];
    for (const source of ['clips', 'satellite']) {
        const key = `${source}/_index/manifest.v1.json`;
        const raw = await fs.readFile(path.join(distDir, key), 'utf8').catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
        });
        if (raw === null) continue;
        const manifest = JSON.parse(raw);
        const tileFiles = manifest.tileFiles.filter((file) => !file.split('/').includes('.DS_Store'));
        if (tileFiles.length === manifest.tileFiles.length) continue;
        const entry = prefix + key;
        const destination = path.join(overlay, entry);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, JSON.stringify({ ...manifest, clipFileCount: tileFiles.length, tileFiles }));
        replacements.push(entry);
    }
    return replacements;
}
