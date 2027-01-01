import { crc32 } from 'node:zlib';

import type { ClipMaterialValue } from '3d-data-builder/formats/unity/animation-clip';
import { parseMaterial } from '3d-data-builder/formats/unity/material';
import type { AssetResolver, ObjectRef } from '3d-data-builder/install/assets/assets';

import {
	PER_DRAW_EMISSIVE_ALBEDO,
	PER_DRAW_EMISSIVE_BREATH,
	PER_DRAW_EMISSIVE_COLOR,
} from '../materials/material-values.ts';

import { lengthTextureTransform, type LengthTiling } from './adjust-length.ts';
import type { EmissiveColors } from './emissive-override.ts';
import type { MaterialValues } from './prefab.ts';
import type { PlayedMaterials } from './renderer-walk.ts';

/** a texture whose tiling follows a length a pose sets, with that length over its preset */
export interface ScaledTiling {
	tiling: LengthTiling;
	ratio: number;
}

/** a float property a looping clip keeps changing on a renderer, at each frame of the loop */
export interface PlayedFloat {
	/** the low 28 bits of the CRC32 of the property's name */
	nameHash: number;
	values: number[];
}

/** the float properties a looping clip keeps changing on a renderer */
export interface PlayedFloats {
	/** seconds per loop */
	duration: number;
	floats: readonly PlayedFloat[];
}

/**
 * samples a renderer's material floats at each frame of the first looping clip that animates them, as
 * `poseFrames` samples the Transforms, so the two stay in step. vector and colour components hold their end
 * values
 *
 * @param played the looping clips that animate the renderer's material values
 * @returns the floats that change over the loop, or `null` when none does
 */
export const playedFloats = (played: readonly PlayedMaterials[]): PlayedFloats | null => {
	const [first] = played;
	const sample = first?.motion.materials ?? null;
	if (first === undefined || sample === null || first.motion.duration <= 0 || first.motion.sampleRate <= 0) {
		return null;
	}
	const { duration, sampleRate } = first.motion;
	const frameCount = Math.max(Math.round(duration * sampleRate), 1);
	const tracks = new Map<number, number[]>();
	for (let frame = 0; frame < frameCount; frame++) {
		for (const { nameHash, component, value } of sample((frame / sampleRate) % duration).get(first.binding) ??
			[]) {
			if (component === null) {
				tracks.getOrInsertComputed(nameHash, () => []).push(value);
			}
		}
	}
	const floats: PlayedFloat[] = [];
	for (const [nameHash, values] of tracks) {
		if (values.length === frameCount && values.some((value) => value !== values[0])) {
			floats.push({ nameHash, values });
		}
	}
	return floats.length === 0 ? null : { duration, floats };
};

/** @returns property names by the hash clip bindings name them with: the low 28 bits of their CRC32 */
const byHash = (names: Iterable<string>): Map<number, string> =>
	new Map(Iterator.from(names).map((name) => [crc32(name) & 0x0fff_ffff, name]));

/**
 * resolves the material values a pose sets on a renderer against one of its materials. clips name properties
 * by a hash of the name, so a value whose property the material doesn't save is left out; so is the tiling of
 * a texture it doesn't save
 *
 * @param resolver bundle reader
 * @param material one of the renderer's materials
 * @param sources.values the values the pose's clips set
 * @param sources.tilings textures whose tiling follows a length the pose sets
 * @param sources.emissive the colours the renderer's `AnimationProperties_Emissive` writes, or `null`:
 *   non-zero-alpha overrides pass through as {@link PER_DRAW_EMISSIVE_COLOR} and
 *   {@link PER_DRAW_EMISSIVE_ALBEDO} so the Lit describer mixes them after linearizing `_EmissiveColor`
 * @param sources.played the floats a looping clip keeps changing, or `null`; they're among `values` too, at
 *   the clip's end
 * @returns the replaced values by name, or `null` when none of this material's are replaced
 */
export const posedMaterialValues = async (
	resolver: AssetResolver,
	material: ObjectRef,
	sources: {
		values: readonly ClipMaterialValue[];
		tilings: readonly ScaledTiling[];
		emissive: EmissiveColors | null;
		played: PlayedFloats | null;
	},
): Promise<MaterialValues | null> => {
	const { values, tilings, emissive, played } = sources;
	if (values.length === 0 && tilings.length === 0 && emissive === null) {
		return null;
	}
	const record = parseMaterial(await resolver.read(material));
	const textures: MaterialValues['textures'] = {};
	for (const { tiling, ratio } of tilings) {
		const slot = record.textures[tiling.texture];
		if (slot !== undefined) {
			textures[tiling.texture] = lengthTextureTransform(slot, tiling, ratio);
		}
	}
	const floatNames = byHash([...Object.keys(record.floats), ...Object.keys(record.ints)]);
	const colorNames = byHash(Object.keys(record.colors));
	const floats: Record<string, number> = {};
	const colors: Record<string, [number, number, number, number]> = {};
	for (const { nameHash, component, value } of values) {
		if (component === null) {
			const name = floatNames.get(nameHash);
			if (name !== undefined) {
				floats[name] = value;
			}
			continue;
		}
		const name = colorNames.get(nameHash);
		if (name !== undefined) {
			colors[name] ??= [...record.colors[name]];
			colors[name][component] = value;
		}
	}
	if (emissive !== null) {
		if (emissive.color[3] !== 0) {
			colors[PER_DRAW_EMISSIVE_COLOR] = emissive.color;
		}
		if (emissive.albedo[3] !== 0) {
			colors[PER_DRAW_EMISSIVE_ALBEDO] = emissive.albedo;
		}
		if (emissive.breath !== null) {
			colors[PER_DRAW_EMISSIVE_BREATH] = [emissive.breath.frequency, emissive.breath.intensity, 0, 0];
		}
	}
	if (Object.keys(floats).length + Object.keys(colors).length + Object.keys(textures).length === 0) {
		return null;
	}
	let motion: MaterialValues['motion'] = null;
	if (played !== null) {
		const moving: Record<string, number[]> = {};
		for (const { nameHash, values: frames } of played.floats) {
			const name = floatNames.get(nameHash);
			if (name !== undefined) {
				moving[name] = frames;
			}
		}
		if (Object.keys(moving).length > 0) {
			motion = { duration: played.duration, floats: moving };
		}
	}
	return { floats, colors, textures, motion };
};
