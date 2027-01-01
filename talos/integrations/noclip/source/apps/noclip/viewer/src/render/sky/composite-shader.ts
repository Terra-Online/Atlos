/**
 * composite shader: combines deferred-lit radiance and celestial layers with the atmosphere sky-view LUT,
 * atmosphere fog, two-layer height fog, volumetric fog, and drifting 3D flow noise.
 *
 * @module
 */

import tgpu, { d, std } from 'typegpu';

import { gbufferShadingModel, SHADING_UNLIT } from '../core/gbuffer.ts';
import { postUniformLayout, viewDepth, viewRay } from '../core/post-schema.ts';

import { skyReadLayout, skyRadiance } from './atmosphere-shader.ts';
import { fogOver, froxelsAt } from './fog-shader.ts';

/** group 2 bind group layout for composite: deferred-lit scene (celestial on sky) and main-pass depth */
export const compositeSceneLayout = tgpu.bindGroupLayout({
	lit: { texture: d.texture2d(d.f32) },
	depth: { texture: d.textureDepth2d() },
	emission: { texture: d.texture2d(d.f32) },
	ga: { texture: d.texture2d(d.f32) },
	gc: { texture: d.texture2d(d.f32) },
	irradiance: { texture: d.texture2d(d.f32) },
	specular: { texture: d.texture2d(d.f32) },
});

/** group 3 bind group layout for composite: height fog 3D flow noise and repeating sampler */
export const compositeFlowNoiseLayout = tgpu.bindGroupLayout({
	flowNoise: { texture: d.texture3d(d.f32) },
	flowNoiseSampler: { sampler: 'filtering' },
});

const driftFog = tgpu.fn(
	[d.vec3f, d.vec3f, d.vec3f, d.vec3f, d.f32],
	d.vec3f,
)((unfogged, fogged, transmittance, position, distance) => {
	'use gpu';
	const post = postUniformLayout.$.post;
	const strength = post.flowNoise.w * std.clamp(1 - distance * post.flowNoiseScale.y, 0, 1);
	if (strength <= 0) {
		return d.vec3f(fogged);
	}
	const samplePos = std.add(std.mul(position, post.flowNoiseScale.x), post.flowNoise.xyz);
	const noise = std.textureSampleLevel(
		compositeFlowNoiseLayout.$.flowNoise,
		compositeFlowNoiseLayout.$.flowNoiseSampler,
		samplePos,
		0,
	).r;
	const amount = std.min(1 - strength + 2 * noise * strength, 1 + std.dot(transmittance, d.vec3f(1 / 3)));
	return std.mix(unfogged, fogged, amount);
});

/** fragment entrypoint compositing sky, celestial layers, deferred lighting, and fog into HDR */
export const fsComposite = tgpu.fragmentFn({
	in: {
		position: d.builtin.position,
		uv: d.vec2f,
	},
	out: d.vec4f,
})((input) => {
	'use gpu';
	const post = postUniformLayout.$.post;
	const px = d.vec2i(input.position.xy);
	const depth = std.textureLoad(compositeSceneLayout.$.depth, px, 0);
	const ray = viewRay(input.uv);
	const direction = std.normalize(ray);
	if (depth <= 0) {
		const lit = std.textureLoad(compositeSceneLayout.$.lit, px, 0);
		// the `clouds` debug view: the raw panorama, unfogged
		if (post.cloud.w > 0.5 && post.cloudShape.w > 0.5) {
			return d.vec4f(lit.rgb, 1);
		}
		const froxels = froxelsAt(
			skyReadLayout.$.froxels,
			skyReadLayout.$.lutSampler,
			input.uv,
			post.skyFog.x * std.dot(direction, post.forward.xyz),
		);
		const sky = std.add(std.mul(skyRadiance(direction), 1 - lit.a), lit.rgb);
		const fog = fogOver(direction, post.skyFog.x, froxels);
		return d.vec4f(std.add(std.mul(sky, fog.transmittance), fog.inscatter), 1);
	}
	const eyeDepth = viewDepth(depth);
	let color = d.vec3f(0);
	if (post.jitter.w === 0) {
		color = std.textureLoad(compositeSceneLayout.$.lit, px, 0).rgb;
	} else {
		color = std.textureLoad(compositeSceneLayout.$.emission, px, 0).xyz;
		const model = gbufferShadingModel(std.textureLoad(compositeSceneLayout.$.ga, px, 0));
		if (model !== SHADING_UNLIT) {
			const albedo = std.textureLoad(compositeSceneLayout.$.gc, px, 0).xyz;
			const step = d.vec2f(post.jitter.w, 2);
			const offset = d.vec2f((post.jitter.w - 1) * 0.5, 0.5);
			const gridSize = d.vec2f(std.textureDimensions(compositeSceneLayout.$.irradiance));
			const limit = std.sub(std.ceil(std.div(post.viewport.xy, step)), d.vec2f(0.5));
			const samplePos = std.clamp(
				std.div(std.sub(input.position.xy, offset), step),
				d.vec2f(0.5),
				limit,
			);
			let uv = std.div(samplePos, gridSize);
			// Avoid mixing a background's light with a foreground silhouette. textureGather
			// returns the four depths starting at the lower left, counterclockwise.
			const depths = std.textureGather(3, compositeSceneLayout.$.irradiance, skyReadLayout.$.lutSampler, uv);
			const delta = std.abs(std.sub(depths, d.vec4f(eyeDepth)));
			const threshold = std.max(eyeDepth * 0.012, 0.02);
			if (std.any(std.gt(delta, d.vec4f(threshold)))) {
				const origin = std.floor(std.sub(samplePos, d.vec2f(0.5)));
				const frac = std.sub(std.sub(samplePos, origin), d.vec2f(0.5));
				const bilinear = std.mul(
					d.vec4f(1 - frac.x, frac.x, frac.x, 1 - frac.x),
					d.vec4f(frac.y, frac.y, 1 - frac.y, 1 - frac.y),
				);
				const taps = std.max(bilinear, d.vec4f(0.002));
				const denom = std.max(d.vec4f(threshold), delta);
				const weights = std.div(taps, std.mul(denom, denom));
				const weighted = std.div(
					d.vec2f(weights.y + weights.z, weights.x + weights.y),
					std.max(1e-12, std.dot(weights, d.vec4f(1))),
				);
				uv = std.div(std.min(std.add(std.add(origin, d.vec2f(0.5)), weighted), limit), gridSize);
			}
			const gain = std.textureSampleLevel(
				compositeSceneLayout.$.irradiance,
				skyReadLayout.$.lutSampler,
				uv,
				0,
			);
			const residual = std.textureSampleLevel(
				compositeSceneLayout.$.specular,
				skyReadLayout.$.lutSampler,
				uv,
				0,
			);
			color = std.add(color, std.add(std.mul(albedo, gain.xyz), residual.xyz));
		}
	}
	const distance = std.length(std.mul(ray, eyeDepth));
	const fog = fogOver(
		direction,
		distance,
		froxelsAt(skyReadLayout.$.froxels, skyReadLayout.$.lutSampler, input.uv, eyeDepth),
	);
	const fogged = driftFog(
		color,
		std.add(std.mul(color, fog.transmittance), fog.inscatter),
		fog.transmittance,
		std.add(post.eye.xyz, std.mul(ray, eyeDepth)),
		distance,
	);
	return d.vec4f(fogged, 1);
});
