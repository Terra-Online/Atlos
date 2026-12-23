import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const archiveImages = Array.from({ length: 6 }, (_, index) =>
    `files/images/reading_sm2l11m1_pic0${index + 1}.webp`,
);

export function archiveImagesPlugin() {
    let publicDir;
    return {
        name: 'archive-images',
        apply: 'build',
        configResolved(config) {
            publicDir = config.publicDir;
        },
        async generateBundle() {
            const { default: sharp } = await import('sharp');
            const files = await Promise.all(archiveImages.map(async (fileName) => {
                const input = join(publicDir, fileName.slice(0, -'.webp'.length));
                // Already-open archive pages resolve these PNG references to .webp.
                const source = await sharp(input).webp({ lossless: true }).toBuffer();
                return { type: 'asset', fileName, source };
            }));
            for (const file of files) this.emitFile(file);
        },
    };
}

export async function verifyArchiveImages(dir) {
    const { default: sharp } = await import('sharp');
    for (const file of archiveImages) {
        try {
            // A cached libvips file handle prevents replacing the artifact on Windows.
            const { format } = await sharp(await readFile(join(dir, file))).metadata();
            if (format !== 'webp') throw new Error(`Expected WebP, got ${format}`);
        } catch (error) {
            throw new Error(`Missing or invalid archive WebP: ${file}. Rebuild the full site first.`, { cause: error });
        }
    }
}
