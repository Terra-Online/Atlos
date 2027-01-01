import type { PipelineCache } from '../../gfx/pipeline-cache.ts';

// r32uint costs four bytes in the render-pass budget, while each
// rgb10a2unorm costs eight despite its four-byte texture footprint.
export const PACKED_FORMAT = 'r32uint';
const KEY = 'resolve packed G-buffer';
const shader = `
@group(0) @binding(0) var surfaceA: texture_2d<u32>;
@group(0) @binding(1) var surfaceB: texture_2d<u32>;

@vertex fn fullscreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}

fn unpackSurfaceWord(word: u32) -> vec4f {
  let fields = (vec4u(word) >> vec4u(0, 10, 20, 30)) & vec4u(1023, 1023, 1023, 3);
  return vec4f(fields) / vec4f(1023, 1023, 1023, 3);
}

struct SurfacePair { @location(0) a: vec4f, @location(1) b: vec4f }

@fragment fn unpack(@builtin(position) position: vec4f) -> SurfacePair {
  let p = vec2i(position.xy);
  return SurfacePair(unpackSurfaceWord(textureLoad(surfaceA, p, 0).x), unpackSurfaceWord(textureLoad(surfaceB, p, 0).x));
}`;

/** Restore the existing normal/decal targets in one full-screen pass. */
export class GBufferResolve {
	readonly #device: GPUDevice;
	readonly #pipelines: PipelineCache;
	#inputs: GPUBindGroup | undefined;

	constructor(device: GPUDevice, pipelines: PipelineCache, targets: GPUColorTargetState[]) {
		this.#device = device;
		this.#pipelines = pipelines;
		void pipelines.prepare(KEY, () => {
			const module = pipelines.module(KEY, shader);
			return { layout: 'auto', vertex: { module }, fragment: { module, targets } };
		});
	}

	resize(): void {
		this.#inputs = undefined;
	}

	encode(encoder: GPUCommandEncoder, colors: GPURenderPassColorAttachment[], a: GPUTextureView, b: GPUTextureView): void {
		const pipeline = this.#pipelines.get(KEY);
		const pass = encoder.beginRenderPass({
			label: KEY,
			colorAttachments: [
				{ view: a, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
				{ view: b, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
			],
		});
		if (pipeline) {
			this.#inputs ??= this.#device.createBindGroup({
				layout: pipeline.getBindGroupLayout(0),
				entries: [
					{ binding: 0, resource: colors[1].view },
					{ binding: 1, resource: colors[2].view },
				],
			});
			pass.setPipeline(pipeline);
			pass.setBindGroup(0, this.#inputs);
			pass.draw(3);
		}
		pass.end();
	}
}
