import type { EnvironmentProfile, RainConfig, SnowConfig } from '@endfield/noclip-format/environment';
import type { LevelEnvironment } from '@endfield/noclip-format/manifest';
import type { PhotoFilter } from '@endfield/noclip-format/photo-filters';
import type { Vec3 } from '@endfield/noclip-format/values';

import {
	type AppliedVolume,
	applyBlend,
	EnvironmentFades,
	type EnvironmentScene,
	planBlend,
	sameApplied,
} from '../environment/blend.ts';
import { type CelestialLook, celestialLook } from '../environment/celestial-look.ts';
import { deriveEnvironment } from '../environment/derive.ts';
import type { Environment } from '../environment/environment.ts';
import { type LensFlareLook, lensFlareLook } from '../environment/lens-flare-look.ts';
import { wetnessParams } from '../environment/wetness.ts';

/** everything the renderers take from one blended environment profile */
export interface EnvironmentLook {
	environment: Environment;
	/** the nebula and planets */
	celestial: CelestialLook;
	/** the sun's lens flare, `null` for none */
	lensFlare: LensFlareLook | null;
	/** `Frame.wetness` */
	wetness: Float32Array;
	/** blended `rainConfig`, or `null` when absent */
	rain: RainConfig | null;
	/** blended `snowConfig`, or `null` when absent */
	snow: SnowConfig | null;
}

/** what {@link EnvironmentState.update} blends at */
export interface BlendInput {
	photoFilter?: PhotoFilter | null;
	/** the loaded package's environment table and manifest, `undefined` without one */
	scene: EnvironmentScene | undefined;
	eye: Vec3;
	/** blend the volumes by position; off applies the global and base volumes fully */
	volumes: boolean;
	/** a phase to show over the base instead of the volumes, or `null` */
	pinnedPhase: number | null;
	/** per conditional set, whether it holds; replaced (not changed in place) when the results change */
	loaded: readonly boolean[];
	/** seconds since the last update, which time-faded volumes advance by */
	dt: number;
}

/**
 * @param profile a blended profile, or `null` for the defaults
 * @returns what the renderers take from it
 */
const lookOf = (profile: EnvironmentProfile | null, filter: PhotoFilter | null): EnvironmentLook => ({
	environment: deriveEnvironment(profile, filter),
	celestial: celestialLook(profile),
	lensFlare: lensFlareLook(profile),
	wetness: wetnessParams(profile?.rain),
	rain: profile?.rain ?? null,
	snow: profile?.snow ?? null,
});

/**
 * the current level's environment blended at the camera: re-plans the blend only when the eye, the settings
 * or a fade moved, and derives a new look only when the planned volumes or factors changed
 */
export class EnvironmentState {
	/** the look in effect */
	look: EnvironmentLook = lookOf(null, null);
	/** the volumes applied at the camera, in order */
	applied: AppliedVolume[] = [];
	/** the time-faded volumes' fade state for the camera */
	readonly fades = new EnvironmentFades();
	/** the current level's base environment, which the volumes blend over */
	#base: LevelEnvironment | null = null;
	/** what the blend was last planned for */
	#eye: Vec3 = [Infinity, Infinity, Infinity];
	#volumes = true;
	#photoFilter: PhotoFilter | null = null;
	#pinnedPhase: number | null = null;
	#loaded: readonly boolean[] = [];
	/** whether {@link look} matches {@link applied} for the current base; `false` forces a re-blend */
	#valid = false;

	/**
	 * sets the environment the volumes blend over, keeping the fades, which follow the camera rather than the
	 * level; the next {@link update} derives a new look
	 *
	 * @param base the current level's base environment, or `null` for the defaults
	 */
	setBase(base: LevelEnvironment | null): void {
		this.#base = base;
		this.#valid = false;
	}

	/**
	 * @param input where and how to blend
	 * @param options.force plan even if nothing changed
	 * @returns the new look, or `null` when it didn't change
	 */
	update(input: BlendInput, options: { force: boolean }): EnvironmentLook | null {
		const { eye } = input;
		const filter = input.photoFilter ?? null;
		const filterChanged = filter !== this.#photoFilter;
		const last = this.#eye;
		if (
			!options.force &&
			!filterChanged &&
			input.volumes === this.#volumes &&
			input.pinnedPhase === this.#pinnedPhase &&
			input.loaded === this.#loaded &&
			!this.fades.animating &&
			eye[0] === last[0] &&
			eye[1] === last[1] &&
			eye[2] === last[2]
		) {
			return null;
		}
		this.#eye = [...eye];
		this.#photoFilter = filter;
		this.#volumes = input.volumes;
		this.#pinnedPhase = input.pinnedPhase;
		this.#loaded = input.loaded;
		const { scene } = input;
		const base = this.#base;
		const plan =
			scene === undefined || base === null
				? null
				: planBlend(
						scene,
						base,
						eye,
						{ volumes: input.volumes, pinnedPhase: input.pinnedPhase, loaded: input.loaded },
						{ fades: this.fades, dt: input.dt },
					);
		const applied = plan?.applied ?? [];
		const unchanged = this.#valid && !filterChanged && sameApplied(this.applied, applied);
		this.applied = applied;
		if (unchanged) {
			return null;
		}
		this.#valid = true;
		this.look = lookOf(plan === null ? null : applyBlend(plan), filter);
		return this.look;
	}
}
