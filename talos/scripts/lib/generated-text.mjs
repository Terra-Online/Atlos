import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';

// Keep Vite's file watchers quiet on repeat builds. Readers of changed JSON
// must see a whole document even when a build runs alongside the dev server.
export async function writeGeneratedText(file, text) {
    try {
        if (await fs.readFile(file, 'utf8') === text) return false;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(temporary, text);
        await fs.rename(temporary, file);
    } finally {
        await fs.rm(temporary, { force: true });
    }
    return true;
}
