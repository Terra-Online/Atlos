import { decodeClothTable } from '@endfield/noclip-format/cloth';
import type { EnvironmentTable } from '@endfield/noclip-format/environment';
import type { WaterTable } from '@endfield/noclip-format/water';

/** Keep all levels and channels of texture inputs also used outside ordinary materials. */
export const externalTextures = (env: EnvironmentTable, water?: WaterTable, cloth?: Uint8Array): Set<number> => {
	const excluded = new Set<number>();
	const protect = (...refs: (number | null | undefined)[]) => {
		for (const id of refs) {
			if (id != null) excluded.add(id);
		}
	};
	if (cloth) protect(decodeClothTable(cloth).windNoiseTexture);
	const rain = env.weather?.rain;
	protect(env.flowNoise, env.weather?.snow?.snowflakeTex, rain?.sceneEffectRainTex,
		rain?.rainWaveTex, rain?.verticalFlowTexture, rain?.rippleTexture,
		rain?.rainSplashTexture, rain?.rainOcclusionSampleNoise);
	const sections = env.sections;
	for (const sky of sections.sky) protect(sky.reflectionMap, sky.skyboxCubeMap);
	for (const fog of sections.volumetricFog) protect(fog.flowVLNoise3DTexture, fog.flowVLNoisePerturb3DTexture);
	for (const cloud of sections.cloud) {
		protect(cloud.cloudTexture, cloud.cloudFlowMap, cloud.lightShaftCloudMaskTexture, cloud.cloudShadowConfig.cloudShadowTexture);
	}
	for (const config of sections.celestial) {
		protect(config.moonConfig.ring.planetRingMap);
		for (const planet of [config.planetConfig, config.talosAlphaConfig]) {
			const mat = planet.skydomeDrawer.drawMaterial;
			protect(planet.ring.planetRingMap, mat?.mainTexture, mat?.emissiveTexture, mat?.ringTexture);
		}
		const advanced = config.advancedPlanetConfig.advancedPlanetMat;
		if (advanced) protect(...Object.values(advanced.textures));
	}
	for (const stars of sections.star) protect(stars.skyBoxStarRangeMap, stars.nebulaMap);
	for (const shadow of sections.shadow) protect(shadow.csmRampTexture);
	for (const lut of sections.colorGrading) protect(lut.colorLookupTexture);
	for (const flare of sections.lensFlare) {
		for (const item of flare.lensFlareData?.elements ?? []) protect(item.lensFlareTexture);
	}
	const global = water?.global;
	if (global) {
		protect(global.normalMaps, global.flowMap, global.causticMap, global.rainMap);
		for (const sector of global.sectors) protect(sector.texture);
	}
	return excluded;
};
