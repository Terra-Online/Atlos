import type { RainConfig, SnowConfig, WeatherAssets } from '@endfield/noclip-format/environment';
import type { Vec3 } from '@endfield/noclip-format/values';

import {
	type CelestialLook,
	type CelestialTextureSlot,
	celestialTextures,
} from '../environment/celestial-look.ts';
import type { Environment } from '../environment/environment.ts';
import type { FrameBindings, FrameTextureSlot } from '../render/frame/frame-bindings.ts';
import type { SceneComposer } from '../render/frame/scene-composer.ts';
import type { PostProcess } from '../render/post/post-process.ts';
import type { TextureStore } from '../render/textures/texture-store.ts';
import type { WeatherRenderer } from '../render/weather/weather-renderer.ts';
import type { Plane } from '../scene/camera.ts';
import { SCENE_PRIORITY, type StreamManager } from '../streaming/stream-manager.ts';
import {
	type StreamedTexture,
	type TextureKind,
	type TextureStream,
	streamWholeTexture,
} from '../streaming/texture-requests.ts';

/** a frame group texture, and where the environment names it */
interface FrameTexture {
	slot: FrameTextureSlot;
	id: (environment: Environment) => number | null;
}

/** the frame group's 2D textures */
const FRAME_TEXTURES: readonly FrameTexture[] = [
	{ slot: 'shadowRamp', id: (environment) => environment.shadow.ramp },
	{ slot: 'cloudShadow', id: (environment) => environment.cloudShadow?.texture ?? null },
];

/**
 * streams the environment's sky and weather textures whole (cloud panorama, flow noise, celestial layers,
 * lens flare images, reflection cubemap, shadow ramp, cloud shadow, rain wetness, falling rain/splash/wave,
 * and snow textures) and binds them as they arrive. call once per traversal.
 *
 * @param source the loaded package's stream and texture store, its flow noise texture, and its weather assets
 * @param look the environment shown, its celestial layers, whether drifting fog is on, and rain/snow configs
 * @param targets where the textures bind
 */
export const updateSkyTextures = (
	source: {
		stream: TextureStream & Pick<StreamManager, 'visibility' | 'get'>;
		textures: TextureStore;
		flowNoise: number | null;
		weather: WeatherAssets | null;
	},
	look: {
		environment: Environment;
		celestial: CelestialLook;
		forward: Vec3;
		eye: Vec3;
		planes: readonly Plane[];
		pixelFactor: number;
		skyVisible: boolean;
		panorama: boolean;
		flowNoise: boolean;
		rain: RainConfig | null;
		snow: SnowConfig | null;
		weather: boolean;
	},
	targets: { composer: SceneComposer; post: PostProcess; bindings: FrameBindings; weather: WeatherRenderer },
): void => {
	const { stream, textures } = source;
	const { environment, rain, snow } = look;
	const whole = (id: number | null, kind: TextureKind): StreamedTexture | null =>
		streamWholeTexture({ stream, textures, id, kind, priority: SCENE_PRIORITY });

	// Depth feedback can lag a turn. Keep already integrated textures bound;
	// only suppress speculative downloads while the opening misses the body.
	const sky = (id: number | null, radius?: number, visible = look.skyVisible) => {
		if (id === null) {
			return null;
		}
		const priority = 80;
		if (!visible && textures.integrated(id) === 0) {
			// A window frame can hide the sky mid-transfer. Finish only the
			// tail already in flight while the view still selects this body.
			const tail = textures.streamable(id, '2d')?.pieces[0];
			if (tail && stream.get(tail.blob)?.state === 'fetching') {
				stream.want(tail.blob, priority);
			}
			return null;
		}
		// Match celestialLod in the shader. At the centre of the disc
		// the angular footprint is smallest. Keep both trilinear levels.
		const width = textures.streamable(id, '2d')?.width;
		const level =
			radius && width
				? Math.max(0, Math.floor(Math.log2(width / (2 * Math.PI * look.pixelFactor * radius))))
				: 0;
		return streamWholeTexture({ stream, textures, id, kind: '2d', priority, level })?.binding ?? null;
	};
	const cloud = look.panorama ? sky(environment.cloud?.texture ?? null, 1) : null;
	// the flow noise is one texture for the whole package, wanted only while an environment drifts
	const flowNoise =
		environment.heightFog.flowNoise === null || !look.flowNoise ? null : whole(source.flowNoise, '3d');
	const celestialIds = celestialTextures(look.celestial, look.forward, {
		eye: look.eye,
		planes: look.planes,
		skyDisc: (direction, radius) => stream.visibility.skyDisc(direction, radius),
	});
	const ray = look.celestial.ray;
	const admitRay = !look.skyVisible || !ray || celestialIds.rayClouds === null ||
		textures.integrated(celestialIds.rayClouds) > 0 ||
		stream.visibility.skySphere(ray.center, Math.max(ray.radius, ray.topRadius, ray.cloudRadius));
	const radius = (slot: CelestialTextureSlot) => {
		if (slot === 'nebula') {
			return 1;
		}
		if (slot === 'sky0Main' || slot === 'sky0Emissive') {
			return look.celestial.sky[0]?.radius;
		}
		if (slot === 'sky1Main' || slot === 'sky1Emissive') {
			return look.celestial.sky[1]?.radius;
		}
		return undefined;
	};
	targets.composer.setSkyTextures({
		cloud,
		flowNoise: flowNoise?.binding ?? null,
		celestial: (slot) =>
			sky(
				celestialIds[slot],
				radius(slot),
				look.skyVisible && (admitRay || !slot.startsWith('ray')) &&
					(!stream.visibility.skyDiscPending || !slot.startsWith('sky')),
			),
	});
	targets.post.setLensFlareTextures((id) => whole(id, '2d'));

	const wetnessActive = rain !== null && rain.enableWetness && rain.wetness > 0;
	const rainWetAssets = wetnessActive ? (source.weather?.rain ?? null) : null;
	targets.composer.setWetnessTextures({
		noise:
			rainWetAssets === null ? null : (whole(rainWetAssets.rainOcclusionSampleNoise, '3d')?.binding ?? null),
		ripple: rainWetAssets === null ? null : (whole(rainWetAssets.rippleTexture, '2d')?.binding ?? null),
		flow: rainWetAssets === null ? null : (whole(rainWetAssets.verticalFlowTexture, '2d')?.binding ?? null),
	});

	const fallingRain = look.weather && rain !== null && rain.enable && rain.intensity > 0;
	const fallingSnow = look.weather && snow !== null && snow.enable && snow.intensity > 0;
	const rainFxAssets = fallingRain ? (source.weather?.rain ?? null) : null;
	const snowFxAssets = fallingSnow ? (source.weather?.snow ?? null) : null;
	targets.weather.setTextures({
		rain: rainFxAssets === null ? null : (whole(rainFxAssets.sceneEffectRainTex, '2d')?.binding ?? null),
		wave: rainFxAssets === null ? null : (whole(rainFxAssets.rainWaveTex, '2d')?.binding ?? null),
		splash: rainFxAssets === null ? null : (whole(rainFxAssets.rainSplashTexture, '2d')?.binding ?? null),
		snow: snowFxAssets === null ? null : (whole(snowFxAssets.snowflakeTex, '2d')?.binding ?? null),
	});

	const reflection = streamWholeTexture({
		stream,
		textures,
		id: environment.reflection,
		kind: 'cube',
		priority: 150,
	});
	targets.bindings.setReflection(reflection?.binding ?? null, reflection?.entry.mipCount ?? 1);
	for (const { slot, id } of FRAME_TEXTURES) {
		targets.bindings.set(slot, whole(id(environment), '2d')?.binding?.view ?? null);
	}
};
