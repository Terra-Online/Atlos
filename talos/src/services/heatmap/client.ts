import { getAuthBase } from '@/services/http/authRuntime';
import { backendFetch } from '@/services/http/backendFetch';
import { cellSize, gridVersion, tileSize, tileSpan, type Scene } from './scenes';

export const heatmapWindows = ['current', '120d', 'all'] as const;
export type HeatmapWindow = typeof heatmapWindows[number];

export type Manifest = {
    v: number;
    policyEpoch: string;
    gridVersion: number;
    scene: string;
    mapId: string;
    levelId: string;
    floor: number;
    cellSize: number;
    tileSize: number;
    lods: number[];
    from: string | null;
    to: string | null;
    publishedThrough: string | null;
    detailFrom: string | null;
    blocks: Array<{ from: string; to: string; tileUrl: string }>;
};

export type Raster = {
    scene: Scene;
    bounds: readonly [minX: number, minZ: number, maxX: number, maxZ: number];
    width: number;
    height: number;
    /** RGBA with the first row at minimum locator Z. */
    pixels: Uint8Array;
};

export class HeatmapHttpError extends Error {
    constructor(readonly status: number) {
        super(`Heatmap request failed (${status})`);
    }
}

const heatmapPath = '/locator/heatmap';

async function readPublic(path: string, signal: AbortSignal, cache?: RequestCache): Promise<Response> {
    const base = getAuthBase();
    const endpoint = new URL(path, base);
    if (endpoint.origin !== new URL(base).origin ||
        (endpoint.pathname !== heatmapPath && !endpoint.pathname.startsWith(`${heatmapPath}/`))) {
        throw new Error('Unexpected heatmap URL');
    }
    const response = await backendFetch(endpoint, { credentials: 'omit', signal, cache });
    if (!response.ok) throw new HeatmapHttpError(response.status);
    return response;
}

export async function readManifest(scene: Scene, window: HeatmapWindow, signal: AbortSignal, cache?: RequestCache): Promise<Manifest> {
    const query = new URLSearchParams({ scene: scene.id, window });
    const response = await readPublic(`${heatmapPath}?${query}`, signal, cache);
    const manifest = await response.json() as Manifest;
    if (manifest?.v !== 1 || manifest.gridVersion !== gridVersion || manifest.scene !== scene.id ||
        manifest.levelId !== scene.levelId || manifest.mapId !== scene.mapId || manifest.floor !== scene.floor ||
        manifest.cellSize !== cellSize || manifest.tileSize !== tileSize ||
        manifest.lods?.length !== 1 || manifest.lods[0] !== 0 || !Array.isArray(manifest.blocks) ||
        manifest.blocks.length > 1 || manifest.blocks.some((block) => typeof block?.tileUrl !== 'string')) {
        throw new Error('Unsupported heatmap manifest');
    }
    return manifest;
}

export function decodeTile(buffer: ArrayBuffer): (index: number) => number | bigint {
    const view = new DataView(buffer);
    const size = tileSize * tileSize;
    if (view.byteLength < 8 || view.getUint32(0, true) !== 0x31304d48 || view.getUint8(4) !== gridVersion || view.getUint16(6, true) !== 0) {
        throw new Error('Invalid heatmap tile header');
    }
    const countWidth = view.getUint8(5);
    if ((countWidth !== 4 && countWidth !== 8) || view.byteLength !== 8 + size * countWidth) {
        throw new Error('Invalid heatmap tile length');
    }
    return countWidth === 4
        ? (index) => view.getUint32(8 + index * 4, true)
        : (index) => view.getBigUint64(8 + index * 8, true);
}

export async function readRaster(scene: Scene, manifest: Manifest, signal: AbortSignal, cache?: RequestCache): Promise<Raster | null> {
    const block = manifest.blocks[0];
    if (!block) return null;
    const [minX, minZ, maxX, maxZ] = scene.tileBounds;
    const columns = maxX - minX + 1;
    const rows = maxZ - minZ + 1;
    const width = columns * tileSize;
    const height = rows * tileSize;
    const tiles = columns * rows;
    const logDensity = new Float32Array(width * height);
    const left = new Uint32Array(height).fill(width);
    const right = new Uint32Array(height);
    let peak = 0;
    let next = 0;
    let failed = false;
    const worker = async () => {
        try {
            while (next < tiles && !failed) {
                signal.throwIfAborted();
                const index = next++;
                const column = index % columns;
                const row = Math.floor(index / columns);
                const url = block.tileUrl.replace('{lod}', '0').replace('{tx}', String(minX + column)).replace('{tz}', String(minZ + row));
                const response = await readPublic(url, signal, cache);
                if (response.status === 204) continue;
                const countAt = decodeTile(await response.arrayBuffer());
                for (let localZ = 0; localZ < tileSize; localZ++) {
                    const z = row * tileSize + localZ;
                    const start = z * width + column * tileSize;
                    for (let localX = 0; localX < tileSize; localX++) {
                        const count = countAt(localZ * tileSize + localX);
                        if (!count) continue;
                        const density = Math.fround(Math.log1p(Number(count)));
                        logDensity[start + localX] = density;
                        const x = column * tileSize + localX;
                        left[z] = Math.min(left[z], x);
                        right[z] = Math.max(right[z], x + 1);
                        peak = Math.max(peak, density);
                    }
                }
            }
        } catch (error) {
            failed = true;
            throw error;
        }
    };
    await Promise.all(Array.from({ length: Math.min(8, tiles) }, worker));
    signal.throwIfAborted();
    if (!peak) return null;

    // Preserve the transparent RGB values even on rows skipped by the blur.
    const pixels = new Uint8Array(width * height * 4);
    new Uint32Array(pixels.buffer).fill(new Uint32Array(Uint8Array.of(255, 50, 32, 0).buffer)[0]);
    for (let row = 0; row < height; row++) {
        // Include the one-cell halo from adjacent rows, even across empty tiles.
        const above = Math.max(0, row - 1);
        const below = Math.min(height - 1, row + 1);
        const from = Math.max(0, Math.min(left[above], left[row], left[below]) - 1);
        const to = Math.min(width, Math.max(right[above], right[row], right[below]) + 1);
        for (let column = from; column < to; column++) {
            const index = row * width + column;
            const up = above * width + column;
            const down = below * width + column;
            const stepLeft = column === 0 ? 0 : 1;
            const stepRight = column === width - 1 ? 0 : 1;
            const adjacent = Math.max(logDensity[up], logDensity[down], logDensity[index - stepLeft], logDensity[index + stepRight]);
            const diagonal = Math.max(logDensity[up - stepLeft], logDensity[up + stepRight], logDensity[down - stepLeft], logDensity[down + stepRight]);
            const density = Math.max(logDensity[index], adjacent * 0.36, diagonal * 0.12);
            if (!density) continue;
            const intensity = density / peak;
            const offset = index * 4;
            pixels[offset + 1] = Math.round(50 + 175 * intensity);
            pixels[offset + 2] = Math.round(32 + 78 * intensity);
            pixels[offset + 3] = Math.round(212 * intensity ** 0.8);
        }
    }
    return { scene, bounds: [minX * tileSpan, minZ * tileSpan, (maxX + 1) * tileSpan, (maxZ + 1) * tileSpan], width, height, pixels };
}
