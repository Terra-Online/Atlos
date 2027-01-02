/* oxlint-disable no-await-in-loop -- resolve hierarchy and collision cooks once per prefab */
import { FormatError } from '@atlos/endfield-formats/binary/binary-reader';
import { MeshTopology } from '@atlos/endfield-formats/unity/mesh';
import { isTransformClass } from '@atlos/endfield-formats/unity/serialized-file';
import { multiplyMatrices, transformPoint, trsMatrix } from '@atlos/endfield-formats/unity/transform';
import type { TypeTreeObject } from '@atlos/endfield-formats/unity/type-tree';
import {
	arrayField,
	asPPtr,
	bytesField,
	isObject,
	numberField,
	objectField,
	pptrField,
	stringField,
} from '@atlos/endfield-formats/unity/values';

import { loadMesh } from '@atlos/endfield-install/assets/asset-decode';
import { objectKey, type AssetResolver, type ObjectRef } from '@atlos/endfield-install/assets/assets';
import { readColliderGeometry } from './collision-inputs.ts';
import { collisionBox } from './collision-ground.ts';
import { bindingKey, clipPaths, posedLocal, type ClipPaths } from './prefabs/pose-paths.ts';
import type { PrefabPose } from './prefabs/prefab.ts';
import { circularRotations } from './circular-rotations.ts';

type Vec3 = [number, number, number];
const xyz = (v: TypeTreeObject): Vec3 => [numberField(v, 'x'), numberField(v, 'y'), numberField(v, 'z')];
const rotation = (v: TypeTreeObject) => [...xyz(v), numberField(v, 'w')];
const identity = () => trsMatrix([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
const corners = (center: Vec3, size: Vec3): Vec3[] =>
 collisionBox(size.map(value => value / 2) as Vec3).vertices.map(point => point.map((value, axis) => value + center[axis]) as Vec3);

/**
 * @param resolver asset reader
 * @param root prefab GameObject
 * @param options wholePrefab retains fixed braces and all collider subtrees; pose applies the same active/transform values used for rendering
 * @returns collision vertices in prefab space, with the selected subtree's rest matrix and rotational pivot
 * @throws for malformed references, unsupported nonempty collision cooks or absent solid support
 */
export const readPrefabSupport = async (resolver: AssetResolver, root: ObjectRef,
 options: { wholePrefab?: boolean; pose?: PrefabPose | null; circular?: boolean; rootMotion?: boolean } = {}) => {
 const clips = options.pose?.clips ?? [];
 const transforms = clips.map(clip => clip.transforms);
	const nodes: {
		key: string;
		paths: ClipPaths;
		parent: string | null;
		matrix: Float32Array;
        local: ReturnType<typeof posedLocal>;
		active: boolean;
		components: { ref: ObjectRef; data: TypeTreeObject }[];
	}[] = [];
	let selected: string | null = null;
	let pivot: string | null = null;
	let translated: string | null = null;
	const seen = new Set<string>();
	const visit = async (go: ObjectRef, parent: (typeof nodes)[number] | null) => {
		const key = objectKey(go);
		if (seen.has(key)) {
			throw new FormatError('cyclic support prefab');
		}
		seen.add(key);
		const data = await resolver.read(go);
		const components = [];
		let transform: { ref: ObjectRef; data: TypeTreeObject } | null = null;
		for (const item of arrayField(data, 'm_Component')) {
			if (!isObject(item)) {
				throw new FormatError('invalid support prefab component');
			}
			const ref = await resolver.resolve(go, pptrField(item, 'component'));
			if (!ref) {
				continue;
			}
			const component = { ref, data: await resolver.read(ref) };
			components.push(component);
			if (isTransformClass(ref.info.classId)) {
				transform = component;
			}
		}
		if (!transform) {
			throw new FormatError('support prefab has no transform');
		}
		const t = transform.data;

        const name = options.pose ? stringField(data, 'm_Name') : '';
        const paths = clipPaths(clips, parent?.paths ?? [], { name, isRoot: parent === null });
        const local = posedLocal({ position: xyz(objectField(t, 'm_LocalPosition')),
            rotation: rotation(objectField(t, 'm_LocalRotation')) as [number, number, number, number],
            scale: xyz(objectField(t, 'm_LocalScale')) }, transforms, paths);
        const matrix = parent ? multiplyMatrices(parent.matrix, trsMatrix(local.position, local.rotation, local.scale)) : identity();
        let enabled = options.pose?.active.get(name);
        for (const [i, clip] of clips.entries()) {
            const path = paths[i];
            if (path !== null && path !== undefined && path !== '') enabled = clip.active.get(bindingKey(path)) ?? enabled;
        }
        const node = { key, paths, parent: parent?.key ?? null, matrix, local,
            active: (parent?.active ?? true) && options.pose?.hidden !== true &&
                (enabled ?? (data.m_IsActive !== false && data.m_IsActive !== 0)), components };

		nodes.push(node);
		for (const component of components) {
			for (const field of options.wholePrefab ? [] : ['MovingPartRoot', 'movingPartRoot', 'rotatingRoot', 'lifted']) {
				if (!(field in component.data)) {
					continue;
				}
				const part = await resolver.resolve(component.ref, pptrField(component.data, field));
				if (part) {
					const partGo = await resolver.resolve(part, pptrField(await resolver.read(part), 'm_GameObject'));
					if (partGo) {
						if (selected !== null && selected !== objectKey(partGo)) {
							throw new FormatError('ambiguous moving support subtree');
						}
						selected = objectKey(partGo);
						if (field === 'rotatingRoot') {
							pivot = selected;
						}
						if (field === 'lifted') {
							translated = selected;
						}
					}
				}
			}
		}
		for (const pointer of arrayField(t, 'm_Children')) {
			const child = await resolver.resolve(transform.ref, asPPtr(pointer));
			if (child) {
				const childGo = await resolver.resolve(child, pptrField(await resolver.read(child), 'm_GameObject'));
				if (childGo) {
					await visit(childGo, node);
				}
			}
		}
	};
	await visit(root, null);
	// MovingPlatform controllers move the model root when the view supplies no
	// dedicated moving part. Other controllers still require their own binding.
	if (selected === null && options.rootMotion && !options.wholePrefab) selected = objectKey(root);
	const byKey = new Map(nodes.map((node) => [node.key, node]));
	if (selected !== null && !byKey.has(selected)) {
		throw new FormatError('moving support subtree is outside prefab');
	}
	const belongs = (node: (typeof nodes)[number]): boolean =>
		!selected || node.key === selected || (node.parent !== null && belongs(byKey.get(node.parent)!));
	const bodyOwners: string[] = [];
    let bodyOwner = '';
    const vertices: Vec3[] = [];
	const bodies: Vec3[][] = [];
	const bodyKinds: ('box' | 'convex' | 'triangle')[] = [];
	const bodyTriangles: (number[][] | null)[] = [];
	const add = (points: Vec3[], kind: 'box' | 'convex' | 'triangle', triangles: number[][] | null = null) => {
		bodyOwners.push(bodyOwner);
        bodyTriangles.push(triangles ?? (kind === 'box' ? collisionBox([1, 1, 1]).triangles : null));
		bodyKinds.push(kind);
		vertices.push(...points);
		bodies.push(points);
	};
	for (const node of nodes) {
        bodyOwner = node.key;
		if (!node.active || !belongs(node)) {
			continue;
		}
		for (const { ref, data } of node.components) {
			if (data.m_Enabled === false || data.m_Enabled === 0 || data.m_IsTrigger === true || data.m_IsTrigger === 1) {
				continue;
			}
			if (ref.info.classId === 65) {
				add(
					corners(xyz(objectField(data, 'm_Center')), xyz(objectField(data, 'm_Size'))).map((p) =>
						transformPoint(node.matrix, p),
					),
					'box',
				);
			}
			// the lifted subtree's collider set is audited together with its local-position controller.
			if (ref.info.classId === 64 && (translated !== null || options.wholePrefab || options.rootMotion)) {
				const mesh = await resolver.resolve(ref, pptrField(data, 'm_Mesh'));
				if (!mesh) {
					throw new FormatError('support collider has no mesh');
				}
				const kind = data.m_Convex === true || data.m_Convex === 1 ? 'convex' : 'triangle';
				const source = await resolver.read(mesh);
				let points: Vec3[];
				let triangles: number[][] | null = null;
				if (kind === 'convex' || bytesField(source, 'm_BakedTriangleCollisionMesh').length) {
					const geometry = readColliderGeometry(source, kind, false);
                    points = geometry.vertices; triangles = geometry.triangles;
				} else {
					// ordinary nonconvex colliders can retain their actual source mesh instead of a cook.
					// only its indexed static triangles contribute; unused vertices and render bounds do not.
					const decoded = await loadMesh(resolver, mesh);
					if (decoded.skin || !decoded.submeshes.length) {
						throw new FormatError('support collider source mesh is not static triangles');
					}
					const indices = new Set<number>();
                    const indexed: number[] = [];
					for (const part of decoded.submeshes) {
						if (part.topology !== MeshTopology.Triangles || part.indexCount % 3 !== 0) {
							throw new FormatError('unsupported support collider source topology');
						}
						for (const index of decoded.indices.subarray(
							part.firstIndex,
							part.firstIndex + part.indexCount,
						)) {
							const vertex = index + part.baseVertex;
							if (!Number.isInteger(vertex) || vertex < 0 || vertex >= decoded.vertexCount) {
								throw new FormatError('invalid support collider source index');
							}
							indices.add(vertex); indexed.push(vertex);
						}
					}
					const remap = new Map([...indices].map((index, i) => [index, i]));
                    triangles = Array.from({ length: indexed.length / 3 }, (_, i) => indexed.slice(i * 3, i * 3 + 3).map(index => remap.get(index)!));
					points = [...indices].map((index): Vec3 => [
						decoded.positions[index * 3],
						decoded.positions[index * 3 + 1],
						decoded.positions[index * 3 + 2],
					]);
				}
				add(
					points.map((p) => transformPoint(node.matrix, p)),
					kind,
					triangles,
				);
			}
			if (ref.info.classId !== 135183052) {
				continue;
			}
			for (const item of arrayField(data, 'm_BoxColliders')) {
				if (isObject(item) && item.isTrigger !== true) {
					const m = multiplyMatrices(
						node.matrix,
						trsMatrix(xyz(objectField(item, 'position')), rotation(objectField(item, 'rotation')), [1, 1, 1]),
					);
					add(
						corners([0, 0, 0], xyz(objectField(item, 'size'))).map((p) => transformPoint(m, p)),
						'box',
					);
				}
			}
			for (const [field, kind] of [
				['m_MeshColliders', 'triangle'],
				['m_ConvexMeshColliders', 'convex'],
			] as const) {
				for (const item of arrayField(data, field)) {
					if (!isObject(item) || item.isTrigger === true) {
						continue;
					}
					const mesh = await resolver.resolve(ref, pptrField(item, 'mesh'));
					if (!mesh) {
						throw new FormatError('support collider has no mesh');
					}
					const geometry = readColliderGeometry(await resolver.read(mesh), kind, false);
					const m = multiplyMatrices(
						node.matrix,
						trsMatrix(
							xyz(objectField(item, 'position')),
							rotation(objectField(item, 'rotation')),
							xyz(objectField(item, 'scale')),
						),
					);
					add(
						geometry.vertices.map((p) => transformPoint(m, p)),
						kind,
						geometry.triangles,
					);
				}
			}
		}
	}
	if (!vertices.length) throw new FormatError('prefab has no decoded solid support');
    if (vertices.some(point => !point.every(Number.isFinite))) throw new FormatError('prefab collider contains nonfinite vertices');
	return {
        circular: options.circular ? circularRotations(nodes, bodyOwners, clips) : [],
		bodies,
		bodyKinds,
		bodyTriangles,
		pivot: pivot ? (byKey.get(pivot)?.matrix ?? null) : null,
		translationRoot: translated ? (byKey.get(translated)?.matrix ?? null) : null,
		movingPart: selected !== null,
        movingRoot: selected ? (byKey.get(selected)?.matrix ?? null) : null,
	};
};
