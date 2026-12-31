import type { LevelInfo } from '@endfield/noclip-format/manifest';

/**
 * what the viewer shows instead of the lit image, in the order of their `Frame.flags.y` codes: material
 * channels; `clouds`, the raw cloud panorama in place of the sky; and `gaps`, grey surfaces with amber
 * stripes on the meshes whose material is drawn without something the game draws (`MaterialLook.gaps`)
 */
export const DEBUG_VIEWS = [
	'lit',
	'albedo',
	'normals',
	'roughness',
	'ambient',
	'clouds',
	'gaps',
	'depth',
] as const;

export type DebugView = (typeof DEBUG_VIEWS)[number];

/**
 * the tonemapping curves the final pass offers, in the order of their `Post.grade.w` codes: the game's
 * modified ACES (its `TonemappingMode.ACES_modified`), Khronos PBR Neutral (not the game's own `Neutral`
 * mode), or a clamp. the game's colour grading applies under the first two
 */
export const TONEMAPPERS = ['game', 'pbr neutral', 'none'] as const;

export type Tonemapper = (typeof TONEMAPPERS)[number];

// Wuling's stands of trees and multi-storey buildings are more expensive
// than the raw instance count alone suggests. Spend the second reduction
// only after a sustained overrun, never on the opening or a still view.
function wulingBudget(id: string): number | undefined {
	switch (id) {
		case 'map02_lv001':
		case 'map02_lv002':
		case 'map02_lv004':
		case 'map02_lv011':
			return 2_120_000;
		case 'map02_lv003':
			// The river village looks through overlapping tree crowns throughout the flyby.
			return 1_720_000;
		case 'map02_lv007':
		case 'map02_lv010':
			return 2_500_000;
		case 'map02_lv005':
		case 'map02_lv008':
			return 2_900_000;
		case 'map02_lv006':
		case 'map02_lv009':
			return 3_300_000;
		case 'indie_dg005':
		case 'indie_dg007':
		case 'indie_dg016':
			return 3_100_000;
	}
}

/**
 * Keep full lighting while it fits. An eight-frame window filters isolated stalls.
 * Use a single direction per camera movement so detail never pulses as the GPU
 * moves back across the budget. Short gaps between input events keep the budget.
 */
export class MotionLighting {
	#step: 0 | 1 | 2 = 0;
	#last = -Infinity;
	#holdUntil = -Infinity;
	#pixels = Infinity;
	#frames = 0;
	#duration = 0;
	#takeoff = 0;
	#underPressure = false;
	#nativeAt = -Infinity;
	#heavy = 0;

	/** Only consecutive, fully loaded native draws can seed the next flight.
	 * Loading, a hidden tab or an idle gap invalidates the measurement. */
	observeNative(nowMs: number, rendered: boolean): void {
		const dt = nowMs - this.#nativeAt;
		if (!rendered || dt >= 120 || dt <= 0) {
			this.#heavy = 0;
		} else {
			// One 60 Hz interval after a missed refresh is common. Keep
			// evidence across these pairs, never across an inactive view.
			const cost = dt >= 40 ? 2 : dt >= 23 ? 1 : -1;
			this.#heavy = Math.max(0, Math.min(this.#heavy + cost, 4));
		}
		this.#nativeAt = rendered ? nowMs : -Infinity;
	}

	/** Two slow windows or a sustained severe overrun allow a smaller motion raster. */
	get underPressure(): boolean {
		return this.#underPressure;
	}

	/** Give sparse sectors a sharper motion image. Once reduced, don't oscillate on a cell edge. */
	motionPixels(nowMs: number, level: Pick<LevelInfo, 'id' | 'instances'> | null): number | undefined {
		if (nowMs >= this.#holdUntil) return undefined;
		const instances = level?.instances ?? 0;
		// A long frame can reset the lighting window before the movement hold
		// expires. Don't reallocate the large targets twice during that gap.
		if (this.#step === 2) this.#underPressure = true;
		// Valley Pass looks into the Hub before the camera crosses its cell boundary.
		const dense = level?.id === 'map01_lv002' || instances > 180_000;
		// The plateau and research park carry over 100K instances each. The
		// mines need more shading headroom than the much sparser quarry.
		const heavy = instances > 100_000 || (instances > 50_000 && this.#step === 2);
		const budget = dense ? 3_350_000 : heavy ? 3_550_000 : instances > 50_000 ? 3_900_000 : 4_500_000;
		const reduced = this.#underPressure && level ? wulingBudget(level.id) : undefined;
		this.#pixels = Math.min(reduced ?? budget, this.#pixels);
		return this.#pixels;
	}

	update(moving: boolean, nowMs: number, denseTravel = false, largeOutput = false): 0 | 1 | 2 {
		if (nowMs >= this.#holdUntil) {
			this.#pixels = Infinity;
			this.#underPressure = false;
		}
		if (!moving || !denseTravel) this.#takeoff = 0;
		if (!moving) return 0;
		const elapsed = nowMs - this.#last;
		this.#last = nowMs;
		if (denseTravel && largeOutput && this.#heavy === 4 && nowMs - this.#nativeAt < 120) {
			this.#step = 2;
			this.#frames = this.#duration = this.#takeoff = 0;
		} else if (elapsed > 300 || elapsed <= 0) {
			this.#step = 0;
			this.#frames = this.#duration = this.#takeoff = 0;
		} else if (this.#step < 2) {
			this.#duration += Math.min(elapsed, 1000 / 30);
			this.#frames++;
			// At roughly 30 FPS or below, allocating an intermediate raster
			// only to rebuild every target again makes takeoff visibly hitch.
			// GPU submission can present a long and a short frame in pairs.
			// Let both count without giving a single hitch enough weight.
			if (denseTravel) this.#takeoff += Math.min(elapsed, 60);
			// On large outputs the intermediate allocation itself can cost
			// multiple refreshes. Use clipped samples so a single late frame
			// cannot qualify an otherwise smooth flight for the direct change.
			const overrun = this.#takeoff >= this.#frames * 32 ||
				(largeOutput && this.#takeoff > 0 && this.#duration >= this.#frames * 23);
			if (denseTravel && this.#step === 0 && this.#frames >= 4 && overrun) {
				this.#step = 2;
				this.#frames = this.#duration = this.#takeoff = 0;
			} else if (this.#frames === 8) {
				if (this.#duration > 8 * (1000 / (largeOutput ? 52 : 48))) {
					this.#step = this.#step === 0 ? 1 : 2;
				}
				this.#frames = this.#duration = this.#takeoff = 0;
			}
		}
		// A turn between two strokes can last longer than the light grid's reset window.
		if (this.#step > 0 || nowMs < this.#holdUntil) this.#holdUntil = nowMs + 750;
		return this.#step;
	}
}

/** what the post chain shows; mirrors the viewer's look options */
export interface PostSettings {
	/** 0 shades all pixels, 1 every other row, 2 one pixel in each 2×2 cell. */
	lightStep?: 0 | 1 | 2;
	/** exposure compensation, EV */
	exposure: number;
	depthOfField: boolean;
	aperture: number;
	focusDistance: number;
	/** follow the game's auto exposure on top of the compensation */
	autoExposure: boolean;
	tonemapper: Tonemapper;
	sky: boolean;
	heightFog: boolean;
	atmosphereFog: boolean;
	/** sway the fog with the environment's flow noise */
	flowNoise: boolean;
	ao: boolean;
	/** screen-space reflections */
	reflections: boolean;
	fastReflections: boolean;
	fastAntialiasing: boolean;
	/** Tighten the current-frame reconstruction footprint under sustained motion pressure. */
	compactReconstruction?: boolean;
	bloom: boolean;
	vignette: boolean;
	/** TAA contrast-adaptive sharpening strength (0 when AA is off or in debug views; 0.3 matching the game) */
	sharpen: number;
	/** anything but `lit` shows the main pass as it is: no exposure, tonemapping, effects or water */
	debugView: DebugView;
}

/**
 * @param settings the settings asked for
 * @returns the settings in effect: debug views turn the look off
 */
export const effectiveSettings = (settings: PostSettings): PostSettings => {
	if (settings.debugView === 'lit') {
		return settings;
	}
	return {
		...settings,
		exposure: 0,
		autoExposure: false,
		tonemapper: 'none',
		depthOfField: false,
		heightFog: false,
		atmosphereFog: false,
		flowNoise: false,
		ao: false,
		reflections: false,
		bloom: false,
		vignette: false,
		sharpen: 0,
	};
};

/**
 * @param settings the post settings
 * @param autoExposure the auto exposure's state
 * @returns the linear exposure the tonemap pass multiplies the scene by
 */
export const postExposure = (settings: PostSettings, autoExposure: { readonly exposure: number }): number =>
	2 ** settings.exposure * (settings.autoExposure ? autoExposure.exposure : 1);
