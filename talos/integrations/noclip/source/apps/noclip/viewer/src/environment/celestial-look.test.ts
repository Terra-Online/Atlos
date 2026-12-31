import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type {
	CelestialAtmosphereObjectConfig,
	CelestialConfig,
	RayPlanetMaterial,
	SkyPlanetMaterial,
	StarConfig,
} from '@endfield/noclip-format/environment';

import { type CelestialInput, celestialLook, celestialTextures } from './celestial-look.ts';

const skyMaterial = (overrides: Partial<SkyPlanetMaterial>): SkyPlanetMaterial => ({
	mainTexture: null,
	emissiveTexture: null,
	ringTexture: null,
	color: [1, 1, 1],
	emissive: [1, 1, 1],
	sharpness: 0,
	backFace: 0,
	ringShadowSoftness: 0,
	...overrides,
});

const rayMaterial = (overrides: Partial<RayPlanetMaterial>): RayPlanetMaterial => ({
	textures: { base: 1, rsm: 2, clouds: 3, lut: 4 },
	center: [0, 0, 0],
	radius: 100,
	groundRadius: 92,
	topRadius: 120,
	cloudRadius: 105,
	viewSamples: 8,
	scaleHeights: [1.68, 1.68],
	mieAnisotropy: 0.76,
	useLut: false,
	rayleigh: [0, 0, 0],
	mie: [0, 0, 0],
	brightness: 1,
	cloudShadows: false,
	light: null,
	lightColor: null,
	lightScale: 1,
	tilt: [
		[1, 0, 0],
		[0, 1, 0],
		[0, 0, 1],
	],
	spin: 0,
	baseTransform: [1, 1, 0, 0],
	tint: [1, 1, 1],
	seaShallow: [0, 0, 0],
	seaDeep: [0, 0, 0],
	fresnel: [0, 0, 0],
	indirect: [0, 0, 0],
	cloudShadow: [1, 1, 1],
	ambient: [0, 0, 0],
	cloudAlpha: 1,
	cloudBrightness: 1,
	roughness: 0.5,
	roughnessFromMap: false,
	...overrides,
});

const skyPlanet = (drawn: boolean): CelestialAtmosphereObjectConfig => ({
	drawPlanetInSkydome: drawn,
	drawPlanetBelowHorizon: false,
	objectProperty: { radius: 1000, selfTiltX: 0, selfTiltZ: 0, selfRotationY: 0 },
	skydomeDrawer: {
		drawMode: 1,
		drawMaterial: skyMaterial({ mainTexture: 1 }),
		pitchYaw: [30, 0],
		incidentLightingPitchYaw: [45, 90],
	},
	enableRing: true,
	ring: { outerRadius: 3000, width: 1000, ringColor: [1, 1, 1, 1], planetRingMap: null },
	enableAtmosphere: false,
	atmosphere: {
		bakeFaceVisibility: false,
		atmosphereHeight: 10,
		numInscatteredSamplePoints: 4,
		numOpticalDepthSamplePoints: 4,
		coff_R: 1,
		heightScale_R: 10,
		atmosphereBrightness: 1,
		atmosphereHueshift: 0,
	},
});

const celestial = (overrides: Partial<CelestialConfig>): CelestialConfig => ({
	moonConfig: {
		radius: 1000,
		orbitRadius: 11000,
		enableRing: false,
		drawPlanetBelowHorizon: false,
		worldLongitude: 0,
		worldLatitude: 0,
		rotationAroundUp: 0,
		ring: { outerRadius: 0, width: 0, ringColor: [0, 0, 0, 0], planetRingMap: null },
	},
	talosAlphaConfig: skyPlanet(false),
	planetConfig: skyPlanet(true),
	advancedPlanetConfig: { drawAdvancedPlanet: false, advancedPlanetMat: null },
	...overrides,
});

describe('celestialLook', () => {
	it('requests the original sky map on turning, including when only its ring or atmosphere reaches the view', () => {
		const config = skyPlanet(true);
		const textures = () => celestialLook({ celestial: celestial({ planetConfig: config }) });
		assert.equal(celestialTextures(textures(), [0, -1, 0]).sky0Main, null);
		assert.equal(celestialTextures(textures(), [0, 1, 0]).sky0Main, 1);
		config.ring.outerRadius = 6000;
		assert.equal(celestialTextures(textures(), [0, -1, 0]).sky0Main, 1);
		config.enableRing = false;
		config.enableAtmosphere = true;
		config.atmosphere.atmosphereHeight = 900;
		assert.equal(celestialTextures(textures(), [0, -1, 0]).sky0Main, 1);
	});

	it('keeps an exposed ring when a roof covers the planet, and restores the disc on a clear view', () => {
		const config = skyPlanet(true);
		config.skydomeDrawer.drawMaterial = skyMaterial({ mainTexture: 1, emissiveTexture: 2, ringTexture: 3 });
		const look = celestialLook({ celestial: celestial({ planetConfig: config }) });
		const visible = (limit: number) =>
			celestialTextures(look, [0, 1, 0], {
				eye: [0, 0, 0],
				planes: [],
				skyDisc: (_, radius) => radius > limit,
			});
		assert.equal(visible(0.4).sky0Ring, null);
		assert.equal(visible(0.2).sky0Ring, 3);
		assert.equal(visible(0.2).sky0Main, null);
		assert.equal(visible(0.2).sky0Emissive, null);
		assert.equal(visible(0).sky0Main, 1);
		assert.equal(visible(0).sky0Emissive, 2);
	});

	it('draws only the sky planets the phase puts in the sky dome', () => {
		const look = celestialLook({ celestial: celestial({}) });
		assert.notEqual(look.sky[0], null);
		assert.equal(look.sky[1], null);
	});

	it('sizes a sky planet by its distance from the moon it is seen from', () => {
		const planet = celestialLook({ celestial: celestial({}) }).sky[0];
		assert.ok(planet !== null);
		// seen from orbitRadius − radius = 10000
		assert.equal(planet.radius, 0.1);
		// pitch 30 puts it 30° up
		assert.ok(Math.abs(planet.center[1] - 0.5) < 1e-9);
		// the ring's v runs from its inner radius (2000) to its outer radius (3000)
		const [, scale, offset] = planet.ring;
		assert.ok(Math.abs(0.2 * scale + offset) < 1e-9);
		assert.ok(Math.abs(0.3 * scale + offset - 1) < 1e-9);
	});

	it('places the ray-traced planet from its lowered material', () => {
		const advancedPlanetMat = rayMaterial({
			center: [0, -1000, 0],
			radius: 100,
			textures: { base: 1, rsm: 2, clouds: 3, lut: 4 },
		});
		const look = celestialLook({
			celestial: celestial({ advancedPlanetConfig: { drawAdvancedPlanet: true, advancedPlanetMat } }),
		});
		assert.ok(look.ray !== null);
		const [x, y, z] = look.ray.center;
		assert.ok(Math.abs(x) < 1e-9 && Math.abs(y + 1000) < 1e-9 && Math.abs(z) < 1e-9);
		const planes: [number, number, number, number][] = [[0, 1, 0, 0]];
		assert.equal(celestialTextures(look, [0, 1, 0], { eye: [0, 0, 0], planes }).rayBase, null);
		// The atmosphere intersects the plane even though the disc is behind it.
		assert.equal(celestialTextures(look, [0, 1, 0], { eye: [0, -890, 0], planes }).rayBase, 1);
	});

	it('packs the star density as the game does, inverted', () => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the stars read
		const star = {
			enableStars: true,
			enableNebula: false,
			starsDensity: 0.015,
			starsTint: [1, 1, 1, 1],
			starsTint1: [1, 1, 1, 1],
			minMaxRange: [100, 1000],
			nebulaTint: [1, 1, 1, 1],
			skyBoxStarRangeMap: 7,
		} as unknown as StarConfig;
		const look = celestialLook({ star });
		assert.equal(look.stars?.densityTexture, 7);
		assert.ok(Math.abs((look.stars?.params[0][0] ?? 0) - 0.985) < 1e-9);
	});

	it('draws the sun disc only where the sky enables it, scaled by the sun and the lux factor', () => {
		const sky: NonNullable<CelestialInput['sky']> = {
			enableSunDisc: true,
			sunDiscRadius: 1,
			sunDiscRampIntensity: 0.25,
			sunDiscColor: [2, 1, 0.5, 1],
			proceduralSkyLuxFactor: 3,
		};
		// the disc's own direction, yaw 180°: the light travels along −z, so the sun lies towards +z. at EV100 0
		// the intensity over π is 0.5
		const light: NonNullable<CelestialInput['light']> = {
			directLux: 0.6 * Math.PI,
			directEV100: 0,
			directPitchYaw: [45, 0],
			sunDiscPitchYawMode: 1,
			sunDiscPitchYaw: [0, 180],
		};
		const look = celestialLook({ sky, light });
		assert.ok(look.sun !== null);
		assert.deepEqual(look.sun.color, [3, 1.5, 0.75]);
		assert.equal(look.sun.sharpness, 8);
		assert.equal(look.sun.ramp, 0.25);
		const [x, y, z] = look.sun.direction;
		assert.ok(Math.abs(x) < 1e-9 && Math.abs(y) < 1e-9 && Math.abs(z - 1) < 1e-9);
		assert.equal(celestialLook({ sky: { ...sky, enableSunDisc: false }, light }).sun, null);
		assert.equal(celestialLook({ sky }).sun, null);
	});
});
