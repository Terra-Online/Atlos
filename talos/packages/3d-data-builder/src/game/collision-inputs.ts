/* oxlint-disable no-await-in-loop -- retain one streamed payload at a time */
import { readCollisionHeightfield } from '3d-data-builder/formats/endfield/collision-heightfield';
import { readEcsCollider } from '3d-data-builder/formats/endfield/ecs-collider';
import {
	parseStreamingChunk,
	type StreamingProperty,
} from '3d-data-builder/formats/endfield/streaming-chunk-data';
import { readCollisionMesh } from '3d-data-builder/formats/unity/collision-mesh';
import { readConvexMesh } from '3d-data-builder/formats/unity/convex-mesh';
import type { TypeTreeObject } from '3d-data-builder/formats/unity/type-tree';
import { aabbField, bytesField } from '3d-data-builder/formats/unity/values';
import { loadTexture } from '3d-data-builder/install/assets/asset-decode';
import type { Context } from '3d-data-builder/install/context';

import type { CollisionInputs, MeshGeometry } from './collision-ground.ts';

/**
 * @param data source Unity Mesh object bound by a collider
 * @param kind requested collision representation
 * @param allowMissingCookBounds whether an empty cook may retain its source bounds as an unknown obstacle
 * @returns decoded collision geometry or an explicitly marked empty-cook bounds record
 * @throws for absent cooks in strict mode, corrupt nonempty cooks or invalid source bounds
 */
export const readColliderGeometry = (
	data: TypeTreeObject,
	kind: 'triangle' | 'convex',
	allowMissingCookBounds: boolean,
): MeshGeometry => {
	const bytes = bytesField(
		data,
		kind === 'convex' ? 'm_BakedConvexCollisionMesh' : 'm_BakedTriangleCollisionMesh',
	);
	if (bytes.length || !allowMissingCookBounds) {
		return kind === 'convex' ? readConvexMesh(bytes) : readCollisionMesh(bytes);
	}
	const { center, extents } = aabbField(data, 'm_LocalAABB');
	if (!center.every(Number.isFinite) || !extents.every((value) => Number.isFinite(value) && value >= 0)) {
		throw new Error('invalid missing-cook collision bounds');
	}
	return {
		vertices: [],
		triangles: [],
		faceRemap: null,
		materials: null,
		bounds: {
			min: [center[0] - extents[0], center[1] - extents[1], center[2] - extents[2]],
			max: [center[0] + extents[0], center[1] + extents[1], center[2] + extents[2]],
		},
		approximation: 'missing-cook-bounds',
	};
};

/** Select base chunks and the enabled terminal-state additions with one shared rule. */
export const collisionChunkFiles = async (
	ctx: Context,
	scene: string,
	cell: { x: number; z: number } | 'global',
	selection: { sceneState: number; sceneStates?: number[]; area: number },
) => {
	const states = new Set(selection.sceneStates ?? [selection.sceneState]);
	return (await ctx.world.cellChunkFiles(scene, cell, { area: selection.area })).filter((file) =>
		states.has(file.sceneState),
	);
};

type Selection = CollisionInputs['selection'] & { solidsOnly?: boolean };
type SourceRecords = {
	name: string;
	records: Iterable<{ id: number; kind: number; properties: StreamingProperty[] }>;
};

/** Decode selected object rows with the same shape and asset rules as ordinary streamed collision. */
export const decodeCollisionRecords = async (
	ctx: Context,
	selection: Selection,
	files: AsyncIterable<SourceRecords>,
	assetMatches?: (assets: string[]) => boolean,
	shared?: Map<string, WeakRef<MeshGeometry>>,
): Promise<Pick<CollisionInputs, 'actors' | 'excludedActors' | 'geometries'>> => {
	const actors = [];
	const excludedActors = [];
	const resolver = await ctx.resolver(),
		paths = await ctx.world.pathLookup();
	const geometries = new Map<string, MeshGeometry>();
	const meshGeometry = async (asset: string, kind: 'triangle' | 'convex') => {
		const key = `${asset}/${kind}`;
		if (geometries.has(key)) return key;
		let mesh = shared?.get(key)?.deref();
		if (!mesh) {
			const hash = BigInt(asset),
				data = await resolver.read(await resolver.findUnique({ hash, path: paths(hash) ?? null }, 43));
			try {
				mesh = readColliderGeometry(data, kind, selection.solidsOnly === true);
				shared?.set(key, new WeakRef(mesh));
			} catch (cause) {
				throw new Error(`cannot decode collision geometry ${key} (${paths(hash) ?? 'unknown asset path'})`, {
					cause,
				});
			}
		}
		geometries.set(key, mesh);
		return key;
	};
	for await (const { name, records } of files) {
		for (const row of records) {
			for (const property of row.properties) {
				const component = property.key >>> 24;
				if (
					row.kind !== 2 ||
					![4, 5, 6, 7, 8, 9, 31].includes(component) ||
					(property.key & 0xffffff) !== 0
				) {
					continue;
				}
				if (property.value.type !== 'blob') {
					throw new Error('expected streamed collider blob');
				}
				const collider = readEcsCollider(property.value.value);
				const bindings = new Map<number, string>();
				for (const p of row.properties) {
					if (p.key >>> 16 !== ((component << 8) | 1)) {
						continue;
					}
					const index = p.key & 0xffff;
					if (
						p.value.type !== 'asset' ||
						p.value.kind !== (collider.terrain ? 3 : 2) ||
						bindings.has(index)
					) {
						throw new Error('invalid collider asset binding');
					}
					bindings.set(index, p.value.hash.toString());
				}
				const count = collider.terrain ? 1 : collider.meshCount;
				if (bindings.size !== count || [...bindings.keys()].some((i) => i >= count)) {
					throw new Error('incomplete collider asset bindings');
				}
				const assets = Array.from({ length: count }, (_, i) => bindings.get(i)!);
				if (assetMatches && !assetMatches(assets)) continue;
				if (((selection.layerMask >>> collider.layer) & 1) === 0) {
					excludedActors.push({ id: row.id, component, file: name, collider, assets });
					continue;
				}
				const shapeGeometry: (string | null)[] = [];
				for (const shape of collider.shapes) {
					shapeGeometry.push(
						shape.kind === 'mesh' && (!selection.solidsOnly || (shape.enabled && !shape.trigger))
							? await meshGeometry(assets[shape.mesh], shape.convex ? 'convex' : 'triangle')
							: null,
					);
				}
				const complexGeometry =
					collider.complex && !selection.solidsOnly
						? await meshGeometry(assets[collider.complex.mesh], 'triangle')
						: null;
				let terrainGeometry: string | null = null;
				if (collider.terrain && (!selection.solidsOnly || collider.terrain.enabled)) {
					const hash = BigInt(assets[0]);
					terrainGeometry = `${hash}/heightfield/${collider.terrain.scale.join('/')}`;
					if (!geometries.has(terrainGeometry)) {
						const texture = await loadTexture(
							resolver,
							await resolver.findUnique({ hash, path: paths(hash) ?? null }, 28),
						);
						if (texture.kind !== '2d' || texture.format.name !== 'RG16') {
							throw new Error('unsupported collision height texture');
						}
						geometries.set(
							terrainGeometry,
							readCollisionHeightfield(texture.levels[0], {
								width: texture.width,
								height: texture.height,
								scale: collider.terrain.scale,
							}),
						);
					}
				}
				actors.push({
					id: row.id,
					component,
					file: name,
					collider,
					assets,
					shapeGeometry,
					complexGeometry,
					terrainGeometry,
				});
			}
		}
	}
	return { actors, excludedActors, geometries: Object.fromEntries(geometries) };
};

/**
 * @param ctx open installation context, reused across cells
 * @param scene source scene identifier
 * @param cell explicit cell coordinates or global chunks
 * @param selection source state, area and layer selection; solidsOnly retains empty-cook bounds as unknown
 *   obstacles
 * @param selected resolved chunks for this cell when known by the caller
 * @param shared immutable meshes from the same installation and collision selection
 * @returns decoded collider inputs with source identity and explicit coverage limits
 */
export const collectCollisionInputs = async (
	ctx: Context,
	scene: string,
	cell: { x: number; z: number } | 'global',
	selection: {
		sceneState: number;
		sceneStates?: number[];
		area: number;
		layerMask: number;
		solidsOnly?: boolean;
	},
	selected?: Awaited<ReturnType<typeof collisionChunkFiles>>,
	shared?: Map<string, WeakRef<MeshGeometry>>,
): Promise<CollisionInputs> => {
	const files = selected ?? (await collisionChunkFiles(ctx, scene, cell, selection));
	if (!files.length) {
		throw new Error('no chunks match the collision selection');
	}
	const records = async function* () {
		for (const file of files) {
			const payload = await ctx.world.readStreamingPayload(file);
			if (!payload) throw new Error(`missing streaming collision input for ${file.name}`);
			const chunk = parseStreamingChunk(payload);
			yield {
				name: file.name,
				records: chunk.rows
					.filter((row) => row.tag === 2)
					.map((row) => ({
						id: row.id,
						kind: row.tag,
						properties: chunk.properties(row),
					})),
			};
		}
	};
	const inputs = await decodeCollisionRecords(ctx, selection, records(), undefined, shared);
	const build = await ctx.world.manifest();
	return {
		version: 1,
		source: { buildGuid: build.guid, contentHash: build.contentHash },
		scene,
		cell,
		selection,
		coverage: {
			scope: cell === 'global' ? 'streamed-ecs-global' : 'streamed-ecs-cell',
			complete: false,
			files: files.map((f) => f.name),
			remaining: [
				cell === 'global' ? 'cell-chunks' : 'global-chunks',
				'mono-colliders',
				'interactive-prefabs',
				'foliage',
				'player-layer-policy',
			],
		},
		...inputs,
	};
};
