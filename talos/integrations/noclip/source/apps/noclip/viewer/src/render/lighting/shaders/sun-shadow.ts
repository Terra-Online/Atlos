/**
 * sun shadow cascade, far shadow map, and cloud shadow TypeGPU helpers.
 *
 * @module
 */

import tgpu, { d, std } from 'typegpu';

import { compactFrame, frameLayout } from '../../core/frame-core.ts';

// Bilinear comparison weights reconstruct the separable [1, w, 1] kernel
// at the subtexel receiver position. The taps track the snapped shadow map
// instead of changing phase with screen pixels or the temporal AA jitter.
const visibilityAt = tgpu.fn(
	[d.vec3f, d.u32, d.f32],
	d.f32,
)((p, layer, softness) => {
	'use gpu';
	const dimensions = d.vec2f(std.textureDimensions(frameLayout.$.shadowMap));
	const uv = std.sub(std.mul(p.xy, dimensions), d.vec2f(0.5));
	const t = std.fract(uv);
	const center = std.add(std.floor(uv), d.vec2f(0.5));
	const w = std.clamp(3.75 - softness * dimensions.x, 1, 4);
	const left = std.sub(d.vec2f(1 + w), std.mul(t, w));
	const right = std.add(d.vec2f(1), std.mul(t, w));
	const lo = std.div(std.sub(center, std.div(std.sub(d.vec2f(1), t), left)), dimensions);
	const hi = std.div(std.add(std.add(center, d.vec2f(1)), std.div(t, right)), dimensions);
	const a = std.textureSampleCompareLevel(frameLayout.$.shadowMap, frameLayout.$.shadowSampler, lo, layer, p.z);
	const b = std.textureSampleCompareLevel(frameLayout.$.shadowMap, frameLayout.$.shadowSampler, d.vec2f(hi.x, lo.y), layer, p.z);
	const c = std.textureSampleCompareLevel(frameLayout.$.shadowMap, frameLayout.$.shadowSampler, d.vec2f(lo.x, hi.y), layer, p.z);
	const last = std.textureSampleCompareLevel(frameLayout.$.shadowMap, frameLayout.$.shadowSampler, hi, layer, p.z);
	const mix = std.div(right, w + 2);
	return std.mix(std.mix(a, b, mix.x), std.mix(c, last, mix.x), mix.y);
});

const shadowReceiver = tgpu.fn(
	[d.vec3f, d.vec3f, d.u32],
	d.vec3f,
)((rel, normal, layer) => {
	'use gpu';
	const frame = frameLayout.$.frame;
	const texel =
		(2 * std.sqrt(frame.shadowSpheres[layer].w)) / d.f32(std.textureDimensions(frameLayout.$.shadowMap).x);
	const nDotL = std.dot(normal, frame.sun.xyz);
	return std.add(rel, std.mul(normal, texel * (1.35 - 0.8 * std.clamp(nDotL, 0, 1))));
});

const cascadeShadow = tgpu.fn(
	[d.vec3f, d.vec3f, d.u32],
	d.f32,
)((rel, normal, cascade) => {
	'use gpu';
	const frame = frameLayout.$.frame;
	const p = std.mul(frame.shadowMatrices[cascade], d.vec4f(shadowReceiver(rel, normal, cascade), 1));
	if (std.any(std.le(p.xyz, d.vec3f(0))) || std.any(std.ge(p.xyz, d.vec3f(1)))) {
		return -1;
	}
	return visibilityAt(p.xyz, cascade, frame.shadowPenumbra[cascade]);
});

const farShadow = tgpu.fn(
	[d.vec3f, d.vec3f],
	d.f32,
)((rel, normal) => {
	'use gpu';
	const frame = frameLayout.$.frame;
	const p = std.mul(frame.shadowMatrices[3], d.vec4f(shadowReceiver(rel, normal, d.u32(3)), 1));
	if (std.any(std.le(p.xyz, d.vec3f(0))) || std.any(std.ge(p.xyz, d.vec3f(1)))) {
		return 1;
	}
	const visibility = visibilityAt(p.xyz, d.u32(3), 0);
	const diff = std.sub(rel, frame.shadowSpheres[3].xyz);
	const edge = std.clamp((1 - std.dot(diff, diff) / frame.shadowSpheres[3].w) * 5, 0, 1);
	return std.mix(1, visibility, edge);
});

const sunShadow = tgpu.fn(
	[d.vec3f, d.vec3f],
	d.f32,
)((rel, normal) => {
	'use gpu';
	const frame = frameLayout.$.frame;
	if (frame.shadowFade.w < 0.5) {
		return 1;
	}
	const near = std.clamp((frame.shadowFade.x - std.dot(rel, rel)) * frame.shadowFade.y, 0, 1);
	let sharp = d.f32(-1);
	if (near > 0) {
		let cascade = d.u32(3);
		for (let i = d.u32(0); i < d.u32(3); i++) {
			const diff = std.sub(rel, frame.shadowSpheres[i].xyz);
			if (std.dot(diff, diff) < frame.shadowSpheres[i].w) {
				cascade = i;
				break;
			}
		}
		if (cascade < d.u32(3)) {
			sharp = cascadeShadow(rel, normal, cascade);
		}
		if (cascade < d.u32(2)) {
			const diff = std.sub(rel, frame.shadowSpheres[cascade].xyz);
			const outer = std.smoothstep(0.81, 1, std.dot(diff, diff) / frame.shadowSpheres[cascade].w);
			if (outer > 0) {
				const next = cascadeShadow(rel, normal, cascade + d.u32(1));
				if (next >= 0) {
					sharp = std.select(next, std.mix(sharp, next, outer), sharp >= 0);
				}
			}
		}
	}
	if (near >= 1 && sharp >= 0) {
		return sharp;
	}
	const far = farShadow(rel, normal);
	if (sharp < 0) {
		return far;
	}
	return std.mix(far, sharp, near);
});

/**
 * sun visibility under the projected cloud shadow at a camera-relative position.
 *
 * @param rel camera-relative position
 * @returns cloud shadow transmittance in `[0, 1]`
 */
export const cloudShadow = tgpu.fn(
	[d.vec3f],
	d.f32,
)((rel) => {
	'use gpu';
	if (compactFrame.$) {
		return 1;
	} else {
		const frame = frameLayout.$.frame;
		if (frame.cloudShadow[0].w < 0.5) {
			return 1;
		}
		const diff = std.sub(std.add(rel, frame.eye.xyz), frame.cloudShadow[0].xyz);
		const proj = std.add(diff, std.mul(frame.cloudShadow[3].xyz, diff.y));
		const uv = std.mul(proj.xz, frame.cloudShadow[1].z);
		const flow = std.mul(frame.cloudShadow[2].xy, frame.eye.w);
		const near = std.textureSampleLevel(
			frameLayout.$.cloudShadowMap,
			frameLayout.$.irradianceRepeat,
			std.add(uv, flow),
			0,
		).x;
		const far = std.textureSampleLevel(
			frameLayout.$.cloudShadowMap,
			frameLayout.$.irradianceRepeat,
			std.add(std.mul(uv, frame.cloudShadow[2].w), flow),
			0,
		).x;
		const range = frame.cloudShadow[1].xy;
		const t = std.clamp((std.length(diff.xz) - range.x) / std.max(range.y - range.x, 1e-4), 0, 1);
		const cloud = std.mix(near, far, t * t * (3 - 2 * t));
		return std.mix(1, cloud, frame.cloudShadow[2].z);
	}
});

const sunLook = tgpu.fn(
	[d.f32],
	d.vec3f,
)((shadow) => {
	'use gpu';
	if (compactFrame.$) {
		return d.vec3f(std.mix(1, std.min(1, shadow), frameLayout.$.frame.shadowLook.x));
	} else {
		const frame = frameLayout.$.frame;
		const sh = std.mix(1, std.min(1, shadow), frame.shadowLook.x);
		if (frame.shadowLook.w < 0.5) {
			return d.vec3f(sh);
		}
		const ramp = std.textureSampleLevel(
			frameLayout.$.shadowRamp,
			frameLayout.$.irradianceClamp,
			d.vec2f(sh, 0.5),
			0,
		).xyz;
		return std.sub(d.vec3f(1), std.mul(std.sub(d.vec3f(1), ramp), 1 - sh));
	}
});

/**
 * per-channel sun visibility combining cascaded shadows, cloud shadows, fixed attenuation, and penumbra ramp.
 *
 * @param rel camera-relative position
 * @param normal world-space surface normal
 * @returns per-channel sun visibility
 */
export const sunVisibility = tgpu.fn(
	[d.vec3f, d.vec3f],
	d.vec3f,
)((rel, normal) => {
	'use gpu';
	const frame = frameLayout.$.frame;
	if (frame.shadowFade.w < 0.5) {
		return d.vec3f(cloudShadow(rel));
	}
	let shadow = frame.shadowLook.z;
	if (frame.shadowLook.y < 0.99) {
		shadow = std.mix(sunShadow(rel, normal) * cloudShadow(rel), frame.shadowLook.z, frame.shadowLook.y);
	}
	return sunLook(shadow);
});

const farVisibility = tgpu.fn(
	[d.vec3f, d.vec3f, d.f32],
	d.vec3f,
)((rel, normal, cloud) => {
	'use gpu';
	const frame = frameLayout.$.frame;
	if (frame.shadowFade.w < 0.5) {
		return d.vec3f(cloud);
	}
	let shadow = frame.shadowLook.z;
	if (frame.shadowLook.y < 0.99) {
		shadow = std.mix(farShadow(rel, normal) * cloud, frame.shadowLook.z, frame.shadowLook.y);
	}
	return sunLook(shadow);
});

/**
 * sun visibility using only the coarse far shadow layer plus cloud shadow.
 *
 * @param rel camera-relative position
 * @param normal world-space surface normal
 * @returns per-channel sun visibility
 */
export const sunVisibilityFar = tgpu.fn(
	[d.vec3f, d.vec3f],
	d.vec3f,
)((rel, normal) => {
	'use gpu';
	return farVisibility(rel, normal, cloudShadow(rel));
});

/**
 * sun visibility using only the coarse far shadow layer without cloud shadows.
 *
 * @param rel camera-relative position
 * @param normal world-space surface normal
 * @returns per-channel sun visibility
 */
export const sunVisibilityFarCloudless = tgpu.fn(
	[d.vec3f, d.vec3f],
	d.vec3f,
)((rel, normal) => {
	'use gpu';
	return farVisibility(rel, normal, 1);
});

// #endregion
