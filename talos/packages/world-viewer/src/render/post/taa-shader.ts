/**
 * temporal antialiasing with upsampling (TAAU): reconstructs the current frame from the 3x3 jittered
 * neighbourhood with a Blackman-Harris-fit Gaussian, reprojects last frame's output through nearest depth
 * plus dynamic velocity, clips history to the neighbourhood's YCoCg variance box, and blends.
 *
 * @module
 */

import tgpu, { d, std } from 'typegpu';

import { postUniformLayout, viewDepth, viewRayNdc } from '../core/post-schema.ts';
import { fromYcocg, toYcocg, luminanceRounded } from '../core/shader-math.ts';

/** per-frame TAA uniforms */
export const TaaSchema = d.struct({
	/** last frame's camera-relative view-projection, unjittered */
	previousViewProj: d.mat4x4f,
	/** this frame's eye minus last frame's (m); w = 1 to drop the history (first frame, resize, cut) */
	eyeDelta: d.vec4f,
	/** the main pass's size: width, height, 1 / width, 1 / height (px) */
	input: d.vec4f,
	/** x = new frame's weight, y = 1 to bypass history, z = 1 bilinear / 0 cubic / -1 stationary cubic, w = compact motion filter */
	params: d.vec4f,
});

/** group 1 bind group layout for the TAA resolve pass */
export const taaLayout = tgpu.bindGroupLayout({
	taa: { uniform: TaaSchema },
	current: { texture: d.texture2d(d.f32) },
	depth: { texture: d.textureDepth2d() },
	history: { texture: d.texture2d(d.f32) },
	linearSampler: { sampler: 'filtering' },
	velocity: { texture: d.texture2d(d.f32) },
	// Depth gathers require a non-filtering sampler even when colour is filterable.
	gatherSampler: { sampler: 'non-filtering' },
});

/** how far out the reconstruction filter reaches: a Gaussian fit to Blackman-Harris over output pixels */
const FILTER = 2.29;
/** the clipping box's half size in standard deviations of the neighbourhood */
const CLIP_SIGMA = 1.25;

/** HDR samples weighted down by their brightness at the shown exposure (Karis) */
const compress = tgpu.fn(
	[d.vec3f],
	d.vec3f,
)((c) => {
	'use gpu';
	return std.div(c, 1 + luminanceRounded(c) * postUniformLayout.$.post.grade.x);
});

const expand = tgpu.fn(
	[d.vec3f],
	d.vec3f,
)((c) => {
	'use gpu';
	return std.div(c, std.max(1 - luminanceRounded(c) * postUniformLayout.$.post.grade.x, 1e-4));
});

/** History at `uv`: one bilinear tap or a five-tap Catmull-Rom filter. */
const sampleHistory = tgpu.fn(
	[d.vec2f],
	d.vec3f,
)((uv) => {
	'use gpu';
	if (taaLayout.$.taa.params.z > 0.5) {
		return std.textureSampleLevel(taaLayout.$.history, taaLayout.$.linearSampler, uv, 0).rgb;
	}
	const size = d.vec2f(std.textureDimensions(taaLayout.$.history));
	const p = std.mul(uv, size);
	const t1 = std.add(std.floor(std.sub(p, d.vec2f(0.5))), d.vec2f(0.5));
	const f = std.sub(p, t1);
	const w0 = std.mul(f, std.add(d.vec2f(-0.5), std.mul(f, std.sub(d.vec2f(1), std.mul(0.5, f)))));
	const w1 = std.add(d.vec2f(1), std.mul(std.mul(f, f), std.add(d.vec2f(-2.5), std.mul(1.5, f))));
	const w2 = std.mul(f, std.add(d.vec2f(0.5), std.mul(f, std.sub(d.vec2f(2), std.mul(1.5, f)))));
	const w3 = std.mul(std.mul(f, f), std.add(d.vec2f(-0.5), std.mul(0.5, f)));
	const w12 = std.add(w1, w2);
	const t0 = std.div(std.sub(t1, d.vec2f(1)), size);
	const t3 = std.div(std.add(t1, d.vec2f(2)), size);
	const t12 = std.div(std.add(t1, std.div(w2, w12)), size);
	let sum = std.mul(
		std.textureSampleLevel(taaLayout.$.history, taaLayout.$.linearSampler, d.vec2f(t12.x, t0.y), 0).rgb,
		w12.x * w0.y,
	);
	sum = std.add(
		sum,
		std.mul(
			std.textureSampleLevel(taaLayout.$.history, taaLayout.$.linearSampler, d.vec2f(t0.x, t12.y), 0).rgb,
			w0.x * w12.y,
		),
	);
	sum = std.add(
		sum,
		std.mul(
			std.textureSampleLevel(taaLayout.$.history, taaLayout.$.linearSampler, t12, 0).rgb,
			w12.x * w12.y,
		),
	);
	sum = std.add(
		sum,
		std.mul(
			std.textureSampleLevel(taaLayout.$.history, taaLayout.$.linearSampler, d.vec2f(t3.x, t12.y), 0).rgb,
			w3.x * w12.y,
		),
	);
	sum = std.add(
		sum,
		std.mul(
			std.textureSampleLevel(taaLayout.$.history, taaLayout.$.linearSampler, d.vec2f(t12.x, t3.y), 0).rgb,
			w12.x * w3.y,
		),
	);
	const weight = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
	return std.max(std.div(sum, weight), d.vec3f(0));
});

/** moves `c` towards the box's centre until it lies inside (Playdead's clip) */
const clipToBox = tgpu.fn(
	[d.vec3f, d.vec3f, d.vec3f],
	d.vec3f,
)((c, lo, hi) => {
	'use gpu';
	const center = std.mul(0.5, std.add(lo, hi));
	const extent = std.add(std.mul(0.5, std.sub(hi, lo)), d.vec3f(1e-5));
	const offset = std.sub(c, center);
	const units = std.abs(std.div(offset, extent));
	const reach = std.max(units.x, std.max(units.y, units.z));
	return std.select(c, std.add(center, std.div(offset, reach)), reach > 1);
});

// The Gaussian is separable. Clamp the axis samples before computing
// distance, including the duplicate edge taps in the original filter.
const axisWeights = tgpu.fn(
	[d.i32, d.i32, d.f32, d.f32, d.f32],
	d.vec3f,
)((center, limit, p, ratio, falloff) => {
	'use gpu';
	const samples = std.clamp(std.add(d.vec3f(d.f32(center)), d.vec3f(-1, 0, 1)), d.vec3f(0), d.vec3f(d.f32(limit)));
	const delta = std.mul(std.add(samples, d.vec3f(0.5 - p)), ratio);
	return std.exp(std.mul(std.mul(delta, delta), -falloff));
});

/** fragment entrypoint for temporal antialiasing resolve */
export const fsTaa = tgpu.fragmentFn({
	in: { uv: d.vec2f, position: d.builtin.position },
	out: d.vec4f,
})((input) => {
	'use gpu';
	const post = postUniformLayout.$.post;
	const taa = taaLayout.$.taa;
	if (taa.params.y > 0.5) {
		return d.vec4f(
			std.textureSampleLevel(taaLayout.$.current, taaLayout.$.linearSampler, input.uv, 0).rgb,
			1,
		);
	}
	// this output pixel's centre in the jittered main-pass image, in its pixels
	const p = std.mul(std.add(input.uv, std.mul(d.vec2f(post.jitter.x, -post.jitter.y), 0.5)), taa.input.xy);
	const size = d.vec2i(taa.input.xy);
	const maxPx = std.sub(size, d.vec2i(1));
	// At 1.5x upsampling the furthest source texel on either axis has at most
	// exp(-2.29 * 1.5^2) weight. Centre the travel filter on the four closest
	// samples. Full-size and stationary frames retain the wider neighbourhood.
	const ratio = std.mul(d.vec2f(std.textureDimensions(taaLayout.$.history)), taa.input.zw);
	const compact = taa.params.w > 0.5 && std.min(ratio.x, ratio.y) >= 1.5;
	const center = d.vec2i(std.floor(std.sub(p, std.select(d.vec2f(0), d.vec2f(0.5), compact))));
	// Soften the falloff over the smaller support to keep thin edges stable across jitter.
	const filter = std.select(d.f32(FILTER), d.f32(1.51), compact);
	const wx = axisWeights(center.x, maxPx.x, p.x, ratio.x, filter);
	const wy = axisWeights(center.y, maxPx.y, p.y, ratio.y, filter);

	let sum = d.vec3f(0);
	let weight = d.f32(0);
	let nearestWeight = d.f32(0);
	let m1 = d.vec3f(0);
	let m2 = d.vec3f(0);
	let lo = d.vec3f(1e9);
	let hi = d.vec3f(-1e9);
	let nearestDepth = d.f32(0);
	let nearestPx = d.vec2i(center);
	if (compact) {
		// The corner between these four texels is unambiguous even at a
		// jitter boundary. Clamp-to-edge reproduces the repeated border taps.
		// Gather starts bottom left. Restore the loop's row order for depth ties.
		const uv = std.mul(std.add(d.vec2f(center), d.vec2f(1)), taa.input.zw);
		const smp = taaLayout.$.gatherSampler;
		const depths = std.textureGather(taaLayout.$.depth, smp, uv).wzxy;
		const r = std.max(std.textureGather(0, taaLayout.$.current, smp, uv).wzxy, d.vec4f(0));
		const g = std.max(std.textureGather(1, taaLayout.$.current, smp, uv).wzxy, d.vec4f(0));
		const b = std.max(std.textureGather(2, taaLayout.$.current, smp, uv).wzxy, d.vec4f(0));
		// Accumulate in raster order. Reassociating these moments into
		// dot products changes the variance clip on nearly flat surfaces.
		const weights = std.mul(wx.yzyz, wy.yyzz);
		for (let i = 0; i < 4; i++) {
			const c = compress(d.vec3f(r[i], g[i], b[i]));
			const w = weights[i];
			sum = std.add(sum, std.mul(c, w));
			weight += w;
			nearestWeight = std.max(nearestWeight, w);
			const ycocg = toYcocg(c);
			m1 = std.add(m1, ycocg);
			m2 = std.add(m2, std.mul(ycocg, ycocg));
			lo = std.min(lo, ycocg);
			hi = std.max(hi, ycocg);
		}
		const top = std.max(depths.x, depths.y);
		const bottom = std.max(depths.z, depths.w);
		nearestDepth = std.max(top, bottom);
		const right = std.select(depths.w > depths.z, depths.y > depths.x, top >= bottom);
		const delta = d.vec2i(std.select(d.i32(0), d.i32(1), right), std.select(d.i32(0), d.i32(1), bottom > top));
		nearestPx = std.clamp(std.add(center, delta), d.vec2i(0), maxPx);
	} else {
		for (let y = -1; y <= 1; y++) {
			for (let x = -1; x <= 1; x++) {
				const px = std.clamp(std.add(center, d.vec2i(x, y)), d.vec2i(0), maxPx);
				const c = compress(std.max(std.textureLoad(taaLayout.$.current, px, 0).rgb, d.vec3f(0)));
				const w = wx[x + 1] * wy[y + 1];
				sum = std.add(sum, std.mul(c, w));
				weight += w;
				nearestWeight = std.max(nearestWeight, w);
				const ycocg = toYcocg(c);
				m1 = std.add(m1, ycocg);
				m2 = std.add(m2, std.mul(ycocg, ycocg));
				lo = std.min(lo, ycocg);
				hi = std.max(hi, ycocg);
				// reversed-Z: the largest depth is the nearest surface
				const sampleDepth = std.textureLoad(taaLayout.$.depth, px, 0);
				if (sampleDepth > nearestDepth) {
					nearestDepth = sampleDepth;
					nearestPx = d.vec2i(px);
				}
			}
		}
	}
	const current = std.div(sum, std.max(weight, 1e-6));

	// reproject through the nearest depth around the pixel, adding any dynamic object velocity delta
	const ndc = d.vec2f(input.uv.x * 2 - 1, 1 - input.uv.y * 2);
	let previousClip = d.vec4f(0);
	if (nearestDepth <= 0) {
		// the sky: a direction, which the camera's translation doesn't move
		previousClip = std.mul(taa.previousViewProj, d.vec4f(viewRayNdc(ndc), 0));
	} else {
		const rel = std.mul(viewRayNdc(ndc), viewDepth(nearestDepth));
		previousClip = std.mul(taa.previousViewProj, d.vec4f(std.add(rel, taa.eyeDelta.xyz), 1));
	}
	const previousNdc = std.div(previousClip.xy, previousClip.w);
	const staticPrevUv = d.vec2f(previousNdc.x * 0.5 + 0.5, 0.5 - previousNdc.y * 0.5);
	const dynDelta = std.select(
		d.vec2f(0),
		std.textureLoad(taaLayout.$.velocity, nearestPx, 0).rg,
		nearestDepth > 0,
	);
	const previousUv = std.add(staticPrevUv, dynDelta);
	const offscreen = std.any(std.lt(previousUv, d.vec2f(0))) || std.any(std.gt(previousUv, d.vec2f(1)));
	if (taa.eyeDelta.w > 0.5 || previousClip.w <= 0 || offscreen) {
		return d.vec4f(expand(current), 1);
	}

	const count = std.select(d.f32(9), d.f32(4), compact);
	const mean = std.div(m1, count);
	const sigma = std.sqrt(std.max(std.sub(std.div(m2, count), std.mul(mean, mean)), d.vec3f(0)));
	// Four jittered taps can miss a narrow edge present one frame ago.
	// Allow a small amount of local variance beyond the sampled extrema.
	// A flat surface still rejects a disocclusion with different shading.
	const spread = std.mul(std.select(d.f32(CLIP_SIGMA), d.f32(1.45), compact), sigma);
	const slack = std.select(d.vec3f(0), std.add(d.vec3f(0.003), std.mul(sigma, 0.37)), compact);
	const boxLo = std.sub(std.max(lo, std.sub(mean, spread)), slack);
	const boxHi = std.add(std.min(hi, std.add(mean, spread)), slack);
	// At an unchanged output pixel all four outer Catmull-Rom weights
	// are zero. Keep reprojection and filtering for animated geometry.
	let prior = d.vec3f(0);
	if (taa.params.z < 0 && std.allEq(dynDelta, d.vec2f(0))) {
		prior = std.max(std.textureLoad(taaLayout.$.history, d.vec2i(input.position.xy), 0).rgb, d.vec3f(0));
	} else {
		prior = sampleHistory(previousUv);
	}
	const history = fromYcocg(clipToBox(toYcocg(compress(prior)), boxLo, boxHi));
	// when upsampling, the frame counts for less where none of its samples lands near the pixel
	const confidence = std.saturate(nearestWeight / std.exp(-filter * 0.5));
	// A fast reprojected edge should respond to newly uncovered detail;
	// static pixels and subpixel jitter keep the long, smooth history.
	const motion = std.length(std.mul(std.sub(previousUv, input.uv), taa.input.xy));
	const contrast = std.abs(luminanceRounded(std.sub(history, current)));
	const response = std.saturate((motion - 1) * 0.12) * std.saturate(contrast * 8);
	const blend = std.mix(taa.params.x, 0.16, response) * confidence;
	return d.vec4f(expand(std.mix(history, current, blend)), 1);
});
