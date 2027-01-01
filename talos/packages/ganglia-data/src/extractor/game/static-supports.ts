/* oxlint-disable no-await-in-loop -- offline export follows authored placement order */
import {
  levelInteractiveFromValue,
  type LevelInteractive,
} from '@endfield/formats/endfield/level-interactives';
import { isMemoryPackObject } from '@endfield/formats/endfield/memory-pack';
import { UnityClass } from '@endfield/formats/unity/serialized-file';
import { transformPoint, trsMatrix, unityEulerQuaternion } from '@endfield/formats/unity/transform';
import {
  loadDynamicStructures,
  type StructureModel,
} from '@endfield/game-data/game/dynamic/dynamic-structures';
import { loadInteractiveFacilities } from '@endfield/game-data/game/interactives/interactive-facilities';
import { readPrefabSupport } from '@endfield/game-data/game/prefab-support';
import type { PrefabPose } from '@endfield/game-data/game/prefabs/prefab';
import { GameState, type MapVariables } from '@endfield/game-data/game/state/game-state';
import {
  loadMapVariables,
  loadSceneStates,
  defaultSceneStates,
} from '@endfield/game-data/game/state/scene-conditions';
import type { DraftControl, Visibility } from '@endfield/game-data/game/state/scene-control';
import { loadProgressions, progressionId } from '@endfield/game-data/game/state/scenery-variants';
import type { Context } from '@endfield/install/context';
import { VfsGroup } from '@endfield/install/vfs';
import { circularSupport } from '@opendfieldmap/ganglia-data/model/circular-support';
import type { SweptSupport } from '@opendfieldmap/ganglia-data/physical';

import { rainbowBridgeDecks } from './rainbow-bridge-support.ts';

type Row = { row: LevelInteractive; level: string; source: string; owners: string[] };
type Motion = {
  animator: string | null;
  duration: number;
  sampleRate: number;
  loops: boolean;
  paths: readonly number[];
  frames: { time: number; transforms: [number, unknown][] }[];
};
type Support = {
  sourceId?: string;
  id: string;
  level: string;
  template: string;
  source: string;
  model: string;
  pose: string;
  positions: number[];
  indices: number[];
  parts: {
    model: { pathHash: string; position: number[]; rotation: number[]; scale: number[] };
    path: string;
    pose: string;
    source: string;
    motion: Motion[];
  }[];
  motion: 'fixed-terminal-pose' | 'animated-terminal-pose';
};
type ObjectRecord = {
  id: string;
  level: string;
  template: string;
  source: string;
  owners: string[];
  category: string;
  status: string;
  reason?: string;
  representedBy?: string;
};

type Receipt = Pick<Support, 'id' | 'template' | 'level'> & {
  parts: Pick<Support['parts'][number], 'path' | 'model'>[];
};
type Placement = Pick<
  LevelInteractive,
  'template' | 'position' | 'rotation' | 'scale' | 'modelScale'
>;

/**
 * Recognize already imported, uniquely placed source geometry for a stale logical owner reference. This adds
 * an inventory alias, never a guessed model.
 */
export const representedSupport = (
  placed: { row: Placement; level: string },
  supports: readonly Receipt[],
  placements: ReadonlyMap<string, { row: Placement }>,
): string | null => {
  const { row, level } = placed;
  const rotation = unityEulerQuaternion(row.rotation);
  // Templates share a source catalog across levels; only the represented
  // physical instance, rather than its template witness, must share the level.
  const witnesses = supports
    .filter((s) => s.template === row.template)
    .flatMap((s) => {
      const placed = placements.get(s.id)?.row;
      if (!placed || placed.modelScale > 0 !== row.modelScale > 0) return [];
      const q = unityEulerQuaternion(placed.rotation);
      return s.parts
        .filter(
          (p) =>
            p.model.position.every((v, i) => Math.abs(v - placed.position[i]) <= 1e-3) &&
            1 -
              Math.abs(
                unityEulerQuaternion(p.model.rotation).reduce((sum, v, i) => sum + v * q[i], 0),
              ) <
              1e-10,
        )
        .map((p) => ({
          path: p.path,
          scale: p.model.scale.map(
            (v, i) =>
              ((v * row.scale[i]) / placed.scale[i]) *
              (row.modelScale > 0 ? row.modelScale / placed.modelScale : 1),
          ),
        }));
    });
  const matches = supports.filter(
    (s) =>
      s.level === level &&
      s.parts.some((p) => {
        if (
          ![...p.model.position, ...p.model.rotation, ...p.model.scale, ...row.position].every(
            Number.isFinite,
          )
        )
          return false;
        if (
          !witnesses.some(
            (w) =>
              w.path === p.path &&
              w.scale.every((v, i) => Number.isFinite(v) && Math.abs(v - p.model.scale[i]) <= 1e-4),
          ) ||
          p.model.position.some((v, i) => Math.abs(v - row.position[i]) > 1e-3)
        )
          return false;
        const q = unityEulerQuaternion(p.model.rotation);
        return 1 - Math.abs(q.reduce((sum, v, i) => sum + v * rotation[i], 0)) < 1e-10;
      }),
  );
  return matches.length === 1 ? matches[0].id : null;
};

/**
 * Names select an audit scope; they never create support geometry. Controllers and destroyed obstructions
 * remain in the object inventory as removed records.
 */
export const supportObjectKind = (name: string): 'support' | 'removed' | 'controller' | null => {
  if (/door|unrealwall|destruct|breakfloor|breakable|shards|electric_fence/i.test(name))
    return 'removed';
  if (/button|switch|terminal|monitor|controller|bamboo_raft_dock/i.test(name)) return 'controller';
  return /bridge|jump_mushroom|rainbow_mushroom|waterwheel|platform|movingplat|gantry|crane|lifter|floater|floating_raft|move_bamboo|unstable|seesaw|dynamicbox|box_for_box_game|trap_floor|barrier|invisible_collider/i.test(
    name,
  )
    ? 'support'
    : null;
};

/**
 * A StructureModel already includes ModelTable and placement scales. Apply it exactly once, preserving the
 * indexed solid shape rather than inventing a top.
 */
export const supportGeometry = (
  body: Pick<Awaited<ReturnType<typeof readPrefabSupport>>, 'bodies' | 'bodyTriangles'>,
  model: StructureModel['model'],
) => {
  const matrix = trsMatrix(model.position, unityEulerQuaternion(model.rotation), model.scale);
  const mirrored = model.scale[0] * model.scale[1] * model.scale[2] < 0;
  const positions: number[] = [],
    indices: number[] = [];
  for (const [i, vertices] of body.bodies.entries()) {
    const triangles = body.bodyTriangles[i];
    if (!triangles) throw new Error('solid collider has no triangle indices');
    const first = positions.length / 3;
    for (const vertex of vertices) {
      const point = transformPoint(matrix, vertex);
      if (!point.every(Number.isFinite)) throw new Error('nonfinite support placement');
      positions.push(...point);
    }
    for (const triangle of triangles) {
      if (
        triangle.length !== 3 ||
        triangle.some((index) => !Number.isInteger(index) || index < 0 || index >= vertices.length)
      )
        throw new Error('invalid solid triangle index');
      const [a, b, c] = triangle.map((index) => index + first);
      indices.push(a, mirrored ? c : b, mirrored ? b : c);
    }
  }
  return { positions, indices };
};

/**
 * ClipMotion.sample is an executable reader, so serialize its authored-rate Transform samples and binding IDs
 * explicitly instead of losing it in JSON.
 */
export const supportMotion = (pose: PrefabPose | null): Motion[] =>
  (pose?.clips ?? []).flatMap((clip) => {
    const motion = clip.motion;
    if (!motion) return [];
    const { duration, sampleRate, loops, paths } = motion;
    if (![duration, sampleRate].every(Number.isFinite) || duration < 0 || sampleRate <= 0)
      throw new Error('invalid support animation timing');
    const count = Math.max(1, Math.ceil(duration * sampleRate));
    const frames = Array.from({ length: count + 1 }, (_, index) => {
      const time = Math.min(index / sampleRate, duration);
      return { time, transforms: [...motion.sample(time)] };
    });
    return [{ animator: clip.animator, duration, sampleRate, loops, paths, frames }];
  });

// Keep unresolved control references separate from a proven terminal exclusion.
const visibility = (
  condition: Visibility,
  values: Record<string, number>,
): 'visible' | 'hidden' | 'unresolved' => {
  let unresolved = false;
  for (const requirements of condition.alternatives) {
    let unknown = false,
      excluded = false;
    for (const { control, mask } of requirements) {
      const value = values[control];
      if (value === undefined) unknown = true;
      else if (((mask >>> value) & 1) === 0) {
        excluded = true;
        break;
      }
    }
    if (!excluded && !unknown) return 'visible';
    if (!excluded && unknown) unresolved = true;
  }
  return unresolved ? 'unresolved' : 'hidden';
};

/** `InteractiveComponentType.PaintingScroll` in LevelData. */
const PAINTING_SCROLL = 254;

/** LevelData's PaintingScroll component owns the map variables its painting restores. */
export const paintingVariables = (
  rows: Iterable<LevelInteractive>,
  config: MapVariables | null,
) => {
  if (!config) return undefined;
  const keys = new Set<number>();
  for (const row of rows) {
    const related = row.componentProperties
      .get(PAINTING_SCROLL)
      ?.find((param) => param.key === 'related_map_var_list');
    if (related?.type !== 8) continue;
    for (const { text } of related.values) {
      if (text && Object.hasOwn(config.ids, text)) keys.add(config.ids[text]);
    }
  }
  return keys.size ? { mapId: config.mapId, keys } : undefined;
};

/**
 * Import passable completed-state scenery from the same placements and poses as the viewer. Geometry with
 * ongoing motion is tagged and retains its motion data; exporting one pose does not establish
 * time-independent traversal feasibility.
 */
export const collectStaticSupports = async (
  ctx: Context,
  scene: string,
  knownIds: ReadonlySet<string>,
) => {
  const objects: ObjectRecord[] = [],
    unsupported: { id: string; template: string; reason: string }[] = [];
  const supports = new Map<string, Support>();
  const circular = new Map<string, SweptSupport>();
  const rows = new Map<string, Row>(),
    byOwner = new Map<string, Row[]>();
  const paths = await ctx.world.pathLookup(),
    reader = await ctx.memoryPack();
  const levels = [...(await ctx.world.levelConfigs()).values()].filter(
    (level) => level.mapId === scene,
  );
  for (const level of levels)
    for (const hash of level.levelDataPathHashes ?? []) {
      const source = paths(hash);
      const file = source && (await ctx.vfs.find(VfsGroup.JsonData, source));
      if (!file) throw new Error('missing static-support level data');
      const data = reader.decode(
        await file.readVerified(),
        'Beyond_Gameplay_LevelDataForMemoryPack',
      );
      if (!isMemoryPackObject(data) || !Array.isArray(data.interactives))
        throw new Error('invalid static-support level data');
      for (const raw of data.interactives) {
        if (!isMemoryPackObject(raw) || typeof raw.levelLogicId !== 'string') continue;
        const row = levelInteractiveFromValue(raw, BigInt(raw.levelLogicId)),
          id = String(row.id);
        if (rows.has(id)) continue;
        const owners = [...row.componentProperties.values()].flatMap((params) =>
          params
            .filter((param) => param.key === 'dynamic_entity_id')
            .flatMap((param) =>
              param.values.filter((atom) => atom.bits > 0n).map((atom) => String(atom.bits)),
            ),
        );
        const placed: Row = { row, level: level.id, source: source!, owners };
        rows.set(id, placed);
        for (const owner of owners) byOwner.set(owner, [...(byOwner.get(owner) ?? []), placed]);
      }
    }
  const records = new Map<string, ObjectRecord>();
  const record = (placed: Row) => {
    const id = String(placed.row.id);
    let item = records.get(id);
    if (!item) {
      const category = supportObjectKind(placed.row.template) ?? 'dynamic-support';
      item = {
        id,
        level: placed.level,
        template: placed.row.template,
        source: placed.source,
        owners: placed.owners,
        category,
        status: knownIds.has(id)
          ? 'known'
          : category === 'removed' || category === 'controller'
            ? 'excluded'
            : 'pending',
      };
      records.set(id, item);
      objects.push(item);
    }
    return item;
  };
  for (const placed of rows.values()) if (supportObjectKind(placed.row.template)) record(placed);
  const states = await loadSceneStates(ctx.world, scene);
  const progressions = await loadProgressions(ctx.world, scene);
  const variables = await loadMapVariables(ctx.world, scene);
  const game = new GameState({ variables });
  game.note(states.flatMap((state) => (state.condition ? [state.condition] : [])));
  const partition = await ctx.world.partition(scene);
  const levelsByTag = new Map((partition?.levels ?? []).map((level) => [level.tag, level.id]));
  const painting = paintingVariables(
    [...rows.values()].map(({ row }) => row),
    variables,
  );
  const dynamic = await loadDynamicStructures(ctx, scene, partition, game, { painting });
  const values: Record<string, number> = {
    ...game.defaults(),
    ...Object.fromEntries(dynamic.controls.map((control) => [control.id, control.default])),
    ...Object.fromEntries(
      progressions.map((progression) => [
        progressionId(progression.kind, progression.key),
        progression.defaultLevel,
      ]),
    ),
  };
  const enabledStates = defaultSceneStates(states, game);
  const restored = Object.fromEntries(
    dynamic.models.flatMap((model) =>
      model.painting ? [[model.painting.control, model.painting.value]] : [],
    ),
  );
  Object.assign(values, restored);
  const restoredState = Object.keys(restored).length ? { ...game.defaults(), ...restored } : null;
  for (const state of states) {
    values[`sceneState:${state.index}`] = Number(
      restoredState && state.condition
        ? visibility({ alternatives: game.requirements(state.condition) }, restoredState) ===
            'visible'
        : enabledStates.has(state.index),
    );
  }
  for (const area of dynamic.areas) values[`area:${area}`] = 1;
  const resolver = await ctx.resolver();
  const bodies = new Map<string, Promise<Awaited<ReturnType<typeof readPrefabSupport>>>>();
  const add = async (item: ObjectRecord, model: StructureModel) => {
    if (knownIds.has(item.id)) return;
    const path = paths(model.model.pathHash)?.toLowerCase();
    if (!path) throw new Error('static-support prefab path unavailable');
    const pose = model.pose?.key ?? 'authored-rest';
    const wheel = /^int_(?:big_)?waterwheel$/.test(item.template);
    const key = `${path}:${pose}:${wheel}`;
    if (!bodies.has(key))
      bodies.set(
        key,
        (async () => {
          const ref = await resolver.findUnique(
            { hash: model.model.pathHash, path },
            UnityClass.GameObject,
          );
          return readPrefabSupport(resolver, ref, {
            wholePrefab: true,
            pose: model.pose,
            circular: wheel,
          });
        })(),
      );
    const body = await bodies.get(key)!;
    const rotating = new Set(body.circular.flatMap((r) => r.bodies));
    if (wheel && !body.circular.length)
      throw new Error('waterwheel has no source-bound circular collider');
    const generated: SweptSupport[] = [];
    for (const [ri, rotor] of body.circular.entries()) {
      if (
        Math.max(...model.model.scale) - Math.min(...model.model.scale) >
        Math.max(...model.model.scale) * 1e-4
      )
        throw new Error('waterwheel has nonuniform placement scale');
      const matrix = trsMatrix(
        model.model.position,
        unityEulerQuaternion(model.model.rotation),
        model.model.scale,
      );
      const pivot = transformPoint(matrix, rotor.pivot);
      const tip = transformPoint(
        matrix,
        rotor.pivot.map((v, i) => v + rotor.axis[i]),
      );
      const delta = tip.map((v, i) => v - pivot[i]),
        norm = Math.hypot(...delta);
      const axis = delta.map((v) => v / norm) as [number, number, number];
      const vertices = rotor.bodies
        .flatMap((i) => body.bodies[i])
        .map((p) => transformPoint(matrix, p));
      const along = vertices.map((p) => p.reduce((n, v, i) => n + (v - pivot[i]) * axis[i], 0));
      const radii = vertices.map((p, j) =>
        Math.hypot(...p.map((v, i) => v - pivot[i] - along[j] * axis[i])),
      );
      const radius = Math.max(...radii);
      // Axle/braces can extend farther sideways than the blade rim. Only
      // source vertices at the actual peripheral contact radius set width.
      const rim = along.filter((_, i) => radius - radii[i] <= Math.max(1e-5, radius * 1e-5));
      const low = Math.min(...rim),
        high = Math.max(...rim);
      const id = body.circular.length === 1 ? item.id : `${item.id}/rotor/${ri}`;
      const ring = circularSupport({
        id,
        level: item.level,
        model: path,
        center: pivot.map((v, i) => v + ((low + high) / 2) * axis[i]) as [number, number, number],
        axis,
        radius,
        halfWidth: (high - low) / 2,
        speed: (2 * Math.PI * radius) / rotor.period,
      });
      if (circular.has(id)) throw new Error('waterwheel has ambiguous model ownership');
      generated.push(ring);
    }
    const geometry = supportGeometry(
      {
        bodies: body.bodies.filter((_, i) => !rotating.has(i)),
        bodyTriangles: body.bodyTriangles.filter((_, i) => !rotating.has(i)),
      },
      model.model,
    );
    if (!geometry.indices.length && !generated.length)
      throw new Error('prefab has no solid triangles');
    const motion = supportMotion(model.pose);
    let support = supports.get(item.id);
    if (!support) {
      support = {
        id: item.id,
        level: item.level,
        template: item.template,
        source: item.source,
        model: path,
        pose,
        positions: [],
        indices: [],
        parts: [],
        motion: 'fixed-terminal-pose',
      };
      supports.set(item.id, support);
    }
    const first = support.positions.length / 3;
    for (const coordinate of geometry.positions) support.positions.push(coordinate);
    for (const index of geometry.indices) support.indices.push(index + first);
    support.parts.push({
      model: {
        pathHash: String(model.model.pathHash),
        position: model.model.position,
        rotation: model.model.rotation,
        scale: model.model.scale,
      },
      path,
      pose,
      source: model.source,
      motion,
    });
    for (const ring of generated) circular.set(ring.id, ring);
    if (motion.length) support.motion = 'animated-terminal-pose';
    if (item.status !== 'unresolved')
      item.status =
        motion.length || support.motion === 'animated-terminal-pose' ? 'animated' : 'exported';
  };
  const failed = (item: ObjectRecord, error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    if (/has no decoded solid support|has no solid triangles/.test(reason)) {
      if (item.status === 'pending') {
        item.status = 'no-solid';
        item.reason = reason;
      }
    } else {
      item.status = 'unresolved';
      item.reason = reason;
    }
  };
  const claimed = new Set<string>();
  for (const model of dynamic.models) {
    const path = paths(model.model.pathHash) ?? '';
    const matches =
      model.logicId && rows.has(model.logicId)
        ? [rows.get(model.logicId)!]
        : model.owner
          ? (byOwner.get(model.owner) ?? (rows.has(model.owner) ? [rows.get(model.owner)!] : []))
          : [];
    const placed = matches.find((row) => supportObjectKind(row.row.template) === 'support');
    // A controller may address a separate physical dynamic model. Classify
    // that model by its own prefab rather than removing its whole owner.
    if (!placed && !model.painting && supportObjectKind(path) !== 'support') continue;
    const item = placed
      ? record(placed)
      : {
          id: model.owner ?? model.logicId ?? `dynamic/${model.source}`,
          level: levelsByTag.get(model.levelTag) ?? String(model.levelTag),
          template: path,
          source: model.source,
          owners: model.owner ? [model.owner] : [],
          category: 'dynamic-support',
          status: 'pending',
        };
    if (!placed && !records.has(item.id)) {
      records.set(item.id, item);
      objects.push(item);
    }
    const target = records.get(item.id) ?? item;
    if (knownIds.has(target.id) || target.status === 'excluded') continue;
    // Even an excluded terminal variant establishes dynamic ownership. A
    // fallback at the logical interactive pivot would reintroduce a model
    // that its actual completed-state dynamic owner has hidden.
    claimed.add(target.id);
    const shown = visibility(model.visibility, values);
    if (model.painting === null || shown !== 'visible') {
      if (shown === 'unresolved')
        failed(
          target,
          new Error(`unresolved dynamic visibility: ${JSON.stringify(model.visibility)}`),
        );
      else if (target.status === 'pending') target.status = 'terminal-hidden';
      continue;
    }
    try {
      await add(target, model);
    } catch (error) {
      failed(target, error);
    }
  }
  if (objects.some((item) => item.status === 'pending' && !claimed.has(item.id))) {
    const facilities = await loadInteractiveFacilities(ctx, {
      scene,
      level: null,
      partition,
      scripted: new Set(),
      erosionCores: dynamic.erosionCores,
      interactiveStates: new Map(),
      openTraversal: true,
    });
    const controls: DraftControl[] = [
      ...facilities.progressions,
      ...facilities.created,
      ...facilities.activities,
      ...facilities.proximityControls,
      ...facilities.bridges,
      ...facilities.doors.map((door) => door.control),
      ...facilities.scriptControls.values(),
    ];
    for (const control of controls)
      values[control.id] =
        control.kind === 'bridge' ||
        control.kind === 'created' ||
        control.kind === 'door' ||
        control.kind === 'activation'
          ? 1
          : control.default;
    for (const model of facilities.models) {
      const item = model.logicId ? records.get(model.logicId) : undefined;
      if (!item || item.category !== 'support' || knownIds.has(item.id) || claimed.has(item.id))
        continue;
      const shown = visibility(model.visibility, values);
      if (shown !== 'visible') {
        if (shown === 'unresolved')
          failed(
            item,
            new Error(`unresolved interactive visibility: ${JSON.stringify(model.visibility)}`),
          );
        continue;
      }
      try {
        await add(item, model);
      } catch (error) {
        failed(item, error);
      }
    }
    for (const missing of facilities.standIns) {
      // loadInteractiveFacilities creates stand-in sources as `${path}#${row.id}`.
      const id = /#([1-9]\d*)$/.exec(missing.source)?.[1],
        item = id ? records.get(id) : undefined;
      if (item?.status === 'pending') failed(item, new Error(missing.reason));
    }
  }
  const dynamicOwners = new Set(
    (await ctx.world.dynamicEntities(scene)).flatMap((entity) =>
      entity.uid === null ? [] : [String(entity.uid)],
    ),
  );
  const imported = [...supports.values()].filter((support) => {
    const status = records.get(support.id)?.status;
    return status === 'exported' || status === 'animated';
  });
  for (const item of objects) {
    if (item.status === 'pending') {
      const absentOwners = item.owners.filter((owner) => !dynamicOwners.has(owner));
      if (item.owners.length && absentOwners.length === item.owners.length) {
        const placed = rows.get(item.id);
        const represented = placed && representedSupport(placed, imported, rows);
        if (represented) {
          item.status = 'represented';
          item.representedBy = represented;
          item.reason =
            'logical owner reference absent; matching source geometry is already imported';
          continue;
        }
      }
      item.status = 'unresolved';
      item.reason =
        item.owners.length && absentOwners.length === item.owners.length
          ? `referenced dynamic owner is absent from scene resources: ${absentOwners.join(', ')}`
          : 'no terminal physical model was resolved';
    }
    if (item.status === 'unresolved') {
      supports.delete(item.id);
      for (const id of circular.keys())
        if (id === item.id || id.startsWith(item.id + '/rotor/')) circular.delete(id);
      unsupported.push({
        id: item.id,
        template: item.template,
        reason: item.reason ?? 'unresolved physical model',
      });
    }
  }
  const bridgeDeck = rainbowBridgeDecks(ctx);
  for (const [owner, { row, level, source }] of rows) {
    if (level !== 'map02_lv011' || !row.template.startsWith('int_rainbow_mushroom')) continue;
    const id = `rainbow-bridge/${owner}`;
    try {
      const deck = await bridgeDeck(row.template);
      if (!deck) continue;
      const scale = row.scale.map((value) => value * (row.modelScale > 0 ? row.modelScale : 1));
      const transform = trsMatrix(row.position, unityEulerQuaternion(row.rotation), scale);
      const pose = 'connected-effect-deck';
      supports.set(id, {
        sourceId: owner,
        id,
        level,
        template: row.template,
        source,
        model: deck.path,
        pose,
        positions: deck.positions.flatMap((point) => transformPoint(transform, point)),
        indices: deck.indices,
        parts: [
          {
            model: { pathHash: deck.hash, position: row.position, rotation: row.rotation, scale },
            path: deck.path,
            pose,
            source,
            motion: [],
          },
        ],
        motion: 'fixed-terminal-pose',
      });
      objects.push({
        id,
        level,
        template: row.template,
        source,
        owners: [owner],
        category: 'bridge-deck',
        status: 'exported',
      });
    } catch (error) {
      unsupported.push({
        id,
        template: row.template,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    supports: [...supports.values()],
    circularSupports: [...circular.values()],
    objects,
    unsupported,
  };
};
