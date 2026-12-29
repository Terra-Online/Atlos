import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PackedPackage } from '../../../../.cache/noclip/packages/extractor/src/pack/read-package.ts';
import { layersDataFile } from '../config/local-sources.mjs';

export const inkSidecar = layersDataFile('yinglung-ink-surfaces.json');
export const paintingSidecar = layersDataFile('painting-bridge-surfaces.json');
export const readInkSidecar = async () => JSON.parse(await readFile(inkSidecar, 'utf8'));
export const sameInkSource = (a, b) => a?.buildGuid === b.buildGuid && a?.contentHash === b.contentHash;

export async function openInkPackage(releaseDir, { scene, generation, source }, name = 'Yinglung ink') {
    const pack = await PackedPackage.open(join(releaseDir, 'packages', scene));
    if (pack.manifest.generation !== generation || !sameInkSource(pack.manifest.source, source)) {
        await pack[Symbol.asyncDispose]();
        throw new Error(`Unverified ${name} placements for ${scene}`);
    }
    return pack;
}

async function loadSurfaces(releaseDir, source, sidecar, name, level) {
    if (sidecar?.scene !== 'map02') throw new Error(`Expected ${name} scene map02`);
    if (sidecar.level !== level) throw new Error(`Expected ${name} level ${level}`);
    if (!sameInkSource(source, sidecar.source)) throw new Error(`Mismatched ${name} source`);
    if (!Array.isArray(sidecar.records) || !sidecar.records.length) {
        throw new Error(`Expected non-empty ${name} records`);
    }
    const links = [];
    const ids = new Set();
    for (const [index, record] of sidecar.records.entries()) {
        // Authored records omit the kind. These surfaces become bridge links in both manifests.
        const { id, kind = 'bridge', positions, surface, prefab } = record ?? {};
        const validId = typeof id === 'string' && id.trim().length > 0;
        const entity = `Invalid ${name} entity ` + (validId ? id : 'at index ' + index);
        if (!validId) throw new Error(entity + ': expected a non-empty id');
        if (ids.has(id)) throw new Error(entity + ': duplicate id');
        ids.add(id);
        if (kind !== 'bridge') throw new Error(entity + ': expected bridge kind');
        if (!Array.isArray(positions) || !positions.length) {
            throw new Error(entity + ': expected non-empty positions');
        }
        for (const point of positions) {
            if (!Array.isArray(point) || point.length !== 3 ||
                ![point[0], point[1], point[2]].every(Number.isFinite)) {
                throw new Error(entity + ': expected finite [x, y, z] positions');
            }
        }
        if (!surface || typeof surface !== 'object' || Array.isArray(surface)) {
            throw new Error(entity + ': expected a surface object');
        }
        const { indices } = surface;
        if (!Array.isArray(indices) || !indices.length || indices.length % 3 !== 0) {
            throw new Error(entity + ': expected non-empty surface indices in triples');
        }
        for (const vertex of indices) {
            if (!Number.isInteger(vertex) || vertex < 0 || vertex >= positions.length) {
                throw new Error(entity + ': expected an integer surface index within positions');
            }
        }
        links.push({ id, kind, positions, surface: prefab ? { indices, deck: true } : surface });
    }
    const pack = await openInkPackage(releaseDir, sidecar, name);
    await pack[Symbol.asyncDispose]();
    return { level, links };
}

export async function loadYinglungInkSurfaces(releaseDir, source, sidecar) {
    if (sidecar === undefined) sidecar = await readInkSidecar();
    return loadSurfaces(releaseDir, source, sidecar, 'Yinglung ink', 'map02_lv007');
}

export async function loadPaintingBridgeSurfaces(releaseDir, source) {
    const sidecar = JSON.parse(await readFile(paintingSidecar, 'utf8'));
    return loadSurfaces(releaseDir, source, sidecar, 'painting bridge', 'map02_lv010');
}
