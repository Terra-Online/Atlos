import { hash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { decodeBc7, splitBc7 } from '@endfield/noclip-format/bc7-planes';
import type { BlobRecord } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import { resolveEnvironment } from '@endfield/noclip-format/environment';
import { decodeGeometryTable } from '@endfield/noclip-format/geometry-table';
import { ChainDrawFlags, DrawRole, chainHashMap, decodeChains, decodeInstanceBlock, LOD_GROUP_FLOATS, type InstanceBlock } from '@endfield/noclip-format/instances';
import { CORE_PATHS, type PackageManifest } from '@endfield/noclip-format/manifest';
import { companionStates, type Companion } from '@endfield/noclip-format/oem';
import { probePlanes } from '@endfield/noclip-format/probe-planes';
import { openTraversalPicksByIndex } from '@endfield/noclip-format/story';
import { decodeTextureTable } from '@endfield/noclip-format/texture-table';
import { decodeTree } from '@endfield/noclip-format/tree';

import { applyBlend, EnvironmentFades, planBlend } from '../../../viewer/src/environment/blend.ts';
import { towardsLight } from '../../../viewer/src/environment/sun.ts';
import { alphaTextureOf, Slot } from '../../../viewer/src/looks/look.ts';
import { materialLooks } from '../../../viewer/src/looks/material-looks.ts';
import { Camera } from '../../../viewer/src/scene/camera.ts';
import { buildTileTree } from '../../../viewer/src/scene/tile-tree.ts';
import { Selector } from '../../../viewer/src/streaming/selection.ts';
import type { ContentItem } from '../../../viewer/src/streaming/stream-manager.ts';
import { OPENING_ASPECT, OPENING_REACH, OpeningVisibility } from './opening-visibility.ts';
import { viewState } from './oem-release.ts';

/** A cached trial is usable only after complete reconstruction against the source member. */
export const packBlocks = async (src: Buffer, ref: BlobRecord, cache?: string) => {
	if (src.length < 8192 || ref.rawLength < 16384 || ref.rawLength > 4 * 2 ** 20 ||
		(ref.codec !== BlobCodec.Zstd && ref.codec !== BlobCodec.None)) return null;
	const unpack = (input: Uint8Array, size: number) => zstdDecompressSync(input, { maxOutputLength: size });
	const raw = ref.codec === BlobCodec.Zstd ? unpack(src, ref.rawLength) : src;
	if (raw.length !== ref.rawLength) throw new Error('incorrect BC7 source size');
	const file = cache && join(cache, hash('sha256', src));
	let trial = file ? await readFile(file).catch((err: NodeJS.ErrnoException) => {
		if (err.code !== 'ENOENT') throw err;
		return null;
	}) : null;
	if (!trial) {
		const planes = splitBc7(raw);
		if (!planes) return null;
		const frame = zstdCompressSync(planes, { params: { [constants.ZSTD_c_compressionLevel]: 19 } });
		trial = Buffer.concat([Buffer.alloc(4), frame]);
		trial.writeUInt32LE(planes.length);
	}
	if (trial.length + Math.max(512, src.length * 0.015) >= src.length) return null;
	if (!raw.equals(decodeBc7(trial, ref.rawLength, unpack))) throw new Error('BC7 reconstruction mismatch');
	return trial;
};

/** Compare with the unmodified compressed member, including the tag in the cost. */
export const packProbes = (src: Buffer, ref: BlobRecord) => {
	if (ref.codec !== BlobCodec.Zstd || src.length < 512 || ref.rawLength > 4 * 2 ** 20) return null;
	const options = { maxOutputLength: ref.rawLength };
	const raw = zstdDecompressSync(src, options);
	if (raw.length !== ref.rawLength) throw new Error('invalid cell size');
	let best: Buffer | null = null;
	for (const stride of [16, 4]) {
		const planes = probePlanes(raw, stride, false);
		const frame = zstdCompressSync(planes, { params: { [constants.ZSTD_c_compressionLevel]: 15 } });
		if (frame.length + 1 < (best ?? src).length) best = Buffer.concat([Buffer.of(stride), frame]);
	}
	if (best && !raw.equals(probePlanes(zstdDecompressSync(best.subarray(1), options), best[0], true))) {
		throw new Error('probe reconstruction mismatch');
	}
	return best;
};

// Interleave the grid coordinates so cells on either side of a row boundary remain close.
const spread = (v: number) => {
	let x = (Math.floor(v / 32) + 0x8000) & 0xffff;
	x = (x | (x << 8)) & 0x00ff00ff;
	x = (x | (x << 4)) & 0x0f0f0f0f;
	x = (x | (x << 2)) & 0x33333333;
	return (x | (x << 1)) & 0x55555555;
};

interface Input {
	directory: string;
	blobs: BlobRecord[];
	manifest: PackageManifest;
	members: Map<string, Uint8Array>;
	core: Map<number, Uint8Array>;
}

type LayoutInput = Omit<Input, 'directory'>;
type ReadShard = (name: string) => Promise<Uint8Array>;

const prepareLayout = async ({ blobs, members, manifest, core }: LayoutInput, readShard: ReadShard) => {
	const get = (key: string) => {
		const data = members.get(key);
		if (!data) throw new Error('missing web table: ' + key);
		return key.endsWith('.zst') ? zstdDecompressSync(data) : data;
	};
	const chains = decodeChains(get(CORE_PATHS.chains));
	const index = chainHashMap(chains);
	const geometries = decodeGeometryTable(get(CORE_PATHS.geometries));
	const tree = decodeTree(get(CORE_PATHS.tree));
	const blocks = new Map<number, InstanceBlock>();
	const items = blobs.map(({ kind, archive, rawLength }, blob): ContentItem => ({
		blob, kind, archive, uploadBytes: rawLength, coarseTexture: false, state: 'ready', pinned: false,
		priority: 0, wantedFrame: 0, usedFrame: 0, readFailures: 0, decoded: null, resident: null,
	}));
	// Only instance records are needed. Decode one shard at a time and never materialize the textures.
	const instances = items.filter((item) => item.kind === BlobKind.Instances);
	for (const [id, rows] of Map.groupBy(instances, (item) => item.archive)) {
		const archive = manifest.archives[id];
		if (archive.role !== 'core' && (archive.role !== 'shards' || !/^shards\/[\w.-]+\.czar$/.test(archive.name))) {
			throw new Error('invalid instance archive');
		}
		// oxlint-disable-next-line no-await-in-loop -- keep only one source shard in memory
		const file = archive.role === 'core' ? null : await readShard(archive.name);
		for (const { blob } of rows) {
			const ref = blobs[blob];
			const pos = archive.role === 'core' ? ref.offset : archive.dataOffset + ref.offset;
			const data = file ? file.subarray(pos, pos + ref.length) : core.get(ref.offset);
			if (!data || data.length !== ref.length) throw new Error('missing instance member');
			const raw = ref.codec === BlobCodec.Zstd ? zstdDecompressSync(data, { maxOutputLength: ref.rawLength }) : data;
			blocks.set(blob, decodeInstanceBlock(raw, index));
		}
	}
	const selector = new Selector(buildTileTree(manifest, tree), {
		want: (id) => items[id], get: (id) => items[id], isReady: () => true, markUsed: () => true,
	}, tree.global, manifest.tree.rootSize);
	const camera = new Camera();
	const options = {
		terrain: false, terrainSurface: false, terrainSplat: false, instances: true, global: true,
		hlodTiers: [true, true, true], detailDistance: 160, detail: true, terrainPixels: 3,
	} as const;
	return { get, chains, geometries, blocks, selector, camera, options };
};

/**
 * Rank optional neighbours after the mandatory focal assets. Simulate the
 * opening pose, scene state, visible surfaces and marker shadows without
 * opening texture or mesh archives. The real traversal remains authoritative.
 */
export async function openingGeometry(
	input: LayoutInput, parts: Companion[], readShard: ReadShard, tails: ReadonlyMap<number, number>,
) {
	const { manifest, blobs } = input;
	const { get, chains, geometries, blocks, selector, camera, options } = await prepareLayout(input, readShard);
	const materials = materialLooks(JSON.parse(new TextDecoder().decode(get(CORE_PATHS.materials))));
	const surface = materials.map((look) => {
		const id = look.queue === 'cutout' ? alphaTextureOf(look) : look.queue === 'opaque' ? look.textures[Slot.Base] : null;
		return id === null ? undefined : tails.get(id);
	});
	const scene = {
		manifest,
		environment: resolveEnvironment(JSON.parse(new TextDecoder().decode(get(CORE_PATHS.environment)))),
	};
	const levels = new Map<number, Map<number, number>>();
	for (const [id, block] of blocks) {
		const groups = block.lodGroups;
		if (!groups) continue;
		const sizes = new Map<number, number>();
		for (let i = 0; i < groups.rows.length; i++) sizes.set(groups.rows[i], groups.values[i * LOD_GROUP_FLOATS + 3] / 2);
		levels.set(id, sizes);
	}
	const draws = chains.map((c) => c.distanceOrigin ? [] : c.draws.map((draw) => ({
		blob: geometries.blob(draw.geometry), min: draw.minSquared, max: draw.maxSquared,
		tail: draw.material === null ? undefined : surface[draw.material],
		caster: draw.material !== null && materials[draw.material]?.castsShadows &&
			!!(draw.flags & (ChainDrawFlags.CastsCascades | ChainDrawFlags.CastsStatic)),
		visible: draw.role === DrawRole.Lit && draw.material !== null && materials[draw.material]?.drawn,
		solid: draw.material !== null && materials[draw.material]?.queue === 'opaque',
	})));
	const plans = new Map<string, number[]>();
	const factor = camera.pixelFactor(900);
	const wanted = new Map<number, number>();
	for (const part of parts) {
		const states = companionStates(manifest.states, part);
		const picks = openTraversalPicksByIndex(states.controls);
		for (const point of part.points) {
			const view = point.view;
			if (!view?.focus?.length || point.scene !== manifest.scene.id) continue;
			const eye = camera.position = view.position;
			camera.yaw = view.yaw;
			camera.pitch = view.pitch;
			const planes = camera.frustumPlanes(OPENING_ASPECT, []);
			const { shown, loaded } = viewState(states, point, picks);
			selector.setGroupsShown(shown);
			const level = manifest.levels.find((l) => l.id === point.level)?.environment;
			const plan = level && planBlend(
				scene, level, eye, { volumes: true, pinnedPhase: null, loaded }, { fades: new EnvironmentFades(), dt: 0 },
			);
			const sun = plan && towardsLight(applyBlend(plan).light.directPitchYaw);
			const coverage = new OpeningVisibility(camera, planes, point.position, sun ?? null);
			const selected = selector.run({
				camera, planes, pixelFactor: factor, casters: null, dt: 0, foregroundPending: true,
			}, options, null);
			wanted.clear();
			for (const { first, count, item } of selected.instances) {
				const block = blocks.get(item.blob);
				if (!block) continue;
				const { origin, bounds } = block;
				const group = levels.get(item.blob);
				for (let row = first; row < first + count; row++) {
					const i = row * 6;
					const x = origin[0] + bounds[i] - eye[0];
					const y = origin[1] + bounds[i + 1] - eye[1];
					const z = origin[2] + bounds[i + 2] - eye[2];
					const radius = Math.hypot(bounds[i + 3], bounds[i + 4], bounds[i + 5]);
					const distance = Math.hypot(x, y, z);
					if (distance - radius > OPENING_REACH) {
						continue;
					}
					const ex = bounds[i + 3];
					const ey = bounds[i + 4];
					const ez = bounds[i + 5];
					const facing = planes.every(([a, b, c, d]) =>
						x * a + y * b + z * c + d >= -Math.min(radius, Math.abs(a) * ex + Math.abs(b) * ey + Math.abs(c) * ez + 0.25));
					// Keep shadow-only geometry at image edges. Outside the old sphere
					// envelope admit only a caster directly between the marker and sun.
					const crossed = facing || planes.every(([a, b, c, d]) => a * x + b * y + c * z + d >= -radius);
					const casts = coverage.casts(x, y, z, ex, ey, ez) ||
						(crossed && coverage.intersectsShadow(x, y, z, ex, ey, ez));
					if (!facing && !casts) {
						continue;
					}
					const size = group?.get(row) ?? Math.max(bounds[i + 3], bounds[i + 4], bounds[i + 5]);
					const screen = (2 * size * factor / (Math.max(0.001, distance) * 900)) ** 2;
					for (const { blob, min, max, tail, visible, caster, solid } of draws[block.chains[row]]) {
						if (blob === null || screen <= min || screen > max) continue;
						const direct = facing && visible;
						if (!direct && !(caster && casts)) {
							continue;
						}
						if (direct && solid) {
							coverage.cover(blob, x, y, z, ex, ey, ez);
						}
						// Keep nearby shadows ahead of distant props. A caster outside
						// the old footprint is a speculative read, so use the viewer's discount.
						const score = screen * (direct ? 1 : crossed ? 0.75 : 0.1);
						if (score > (wanted.get(blob) ?? 0)) wanted.set(blob, score);
						if (score > (wanted.get(item.blob) ?? 0)) wanted.set(item.blob, score);
						if (tail !== undefined && direct && screen >= 0.1 ** 2 && score > (wanted.get(tail) ?? 0)) {
							wanted.set(tail, score);
						}
					}
				}
			}
			coverage.promote(wanted);
			for (const id of view.focus) wanted.delete(id);
			const ids = [...wanted.keys()].filter((id) => manifest.archives[blobs[id].archive].role !== 'core');
			ids.sort((a, b) => (wanted.get(b) ?? 0) - (wanted.get(a) ?? 0) || a - b);
			plans.set(point.id, ids);
		}
	}
	return plans;
}

/**
 * Vote for assets together using the same quadtree, point states and camera poses as the viewer.
 * Geometry and low mips must share few archives even where each material owns megabytes of detail.
 * These ranks only change addresses. An unvisited cave, other state or free-flight view still loads.
 */
export const webLayout = async ({ directory, blobs, members, manifest, core }: Input, partitions: Companion[]) => {
	const { get, chains, geometries, blocks, selector, camera, options } = await prepareLayout(
		{ blobs, members, manifest, core }, (name) => readFile(join(directory, name)),
	);
	const textures = decodeTextureTable(get(CORE_PATHS.textures));
	const looks = materialLooks(JSON.parse(new TextDecoder().decode(get(CORE_PATHS.materials))));
	const bands = new Uint8Array(blobs.length);
	const bc = new Set<number>();
	const byTexture: number[][] = [];
	for (let id = 0; id < textures.count; id++) {
		const entry = textures.entry(id);
		if (entry?.status !== 'ready') continue;
		const parts = byTexture[id] = new Array<number>();
		for (const { blob, firstLevel } of entry.pieces) {
			if (entry.format.startsWith('bc7-')) bc.add(blob);
			const size = Math.max(entry.width, entry.height) >> firstLevel;
			bands[blob] = size <= 128 ? 1 : size <= 256 ? 2 : size <= 512 ? 3 : 4;
			parts.push(blob);
		}
	}
	const draws = chains.map((chain) => chain.draws.map((draw) => ({
		geo: geometries.blob(draw.geometry), min: draw.minSquared, max: draw.maxSquared,
		textures: draw.material === null ? [] : looks[draw.material].textures.filter((t) => t !== null),
	})));
	const seen = new Set<number>();
	const surfaces = new Set<number>();
	const count = new Uint32Array(blobs.length);
	const x = new Float64Array(blobs.length);
	const z = new Float64Array(blobs.length);
	const coverage = new Set<string>();
	for (const part of partitions) {
		const states = companionStates(manifest.states, part);
		const picks = openTraversalPicksByIndex(states.controls);
		for (const point of part.points) {
			const view = point.view;
			if (!view || point.scene !== manifest.scene.id) continue;
			const eye = view.position;
			// Similar points within one cell should not outweigh the rest of the level.
			const sector = [point.level, Math.floor(eye[0] / 32), Math.floor(eye[1] / 24),
				Math.floor(eye[2] / 32), Math.floor(view.yaw * 2 / Math.PI)].join('/');
			if (coverage.has(sector)) continue;
			coverage.add(sector);
			camera.position = eye;
			camera.yaw = view.yaw;
			camera.pitch = view.pitch;
			const planes = camera.frustumPlanes(16 / 9, []);
			const pixelFactor = camera.pixelFactor(1080);
			selector.setGroupsShown(viewState(states, point, picks).shown);
			const selected = selector.run({ camera, planes, pixelFactor, casters: null, dt: 0 }, options, null);
			seen.clear();
			surfaces.clear();
			for (const id of view.focus ?? []) seen.add(id);
			for (const range of selected.instances) {
				const block = blocks.get(range.item.blob);
				if (!block) continue;
				const { origin, bounds } = block;
				for (let r = range.first; r < range.first + range.count; r++) {
					const i = 6 * r;
					const dx = origin[0] + bounds[i] - eye[0];
					const dy = origin[1] + bounds[i + 1] - eye[1];
					const dz = origin[2] + bounds[i + 2] - eye[2];
					const radius = Math.hypot(bounds[i + 3], bounds[i + 4], bounds[i + 5]);
					const size = radius * radius * 3 / Math.max(0.01, dx * dx + dy * dy + dz * dz);
					if (size < 1e-6 || planes.some(([a, b, c, d]) => dx * a + dy * b + dz * c + d < -radius)) continue;
					for (const draw of draws[block.chains[r]]) {
						if (size * 2 < draw.min || size * 0.5 > draw.max) continue;
						if (draw.geo !== null) seen.add(draw.geo);
						for (const id of draw.textures) surfaces.add(id);
					}
				}
			}
			for (const id of surfaces) for (const blob of byTexture[id] ?? []) seen.add(blob);
			for (const id of seen) {
				count[id]++;
				x[id] += eye[0];
				z[id] += eye[2];
			}
		}
	}
	const ranks = blobs.map((_, id) => {
		const n = count[id];
		const cell = n ? (spread(x[id] / n) | (spread(z[id] / n) << 1)) >>> 0 : 0;
		// Separate widely reused pieces, followed by local and unsampled assets.
		const priority = n === 0 ? 2 : n * 12 >= coverage.size ? 0 : 1;
		return (bands[id] * 3 + priority) * 2 ** 32 + cell;
	});
	return { bc, ranks };
};
