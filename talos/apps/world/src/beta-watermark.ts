import type { OverlayFrame } from '@endfield/noclip-viewer/host';

const shader = /* wgsl */ `
struct Settings {
    viewport: vec4f,
    quad: vec4f,
    color: vec4f,
};
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var imageSampler: sampler;
@group(0) @binding(2) var image: texture_2d<f32>;

struct Vertex {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) index: u32) -> Vertex {
    let corners = array<vec2f, 6>(
        vec2f(0, 0), vec2f(1, 0), vec2f(0, 1),
        vec2f(0, 1), vec2f(1, 0), vec2f(1, 1),
    );
    let corner = corners[index];
    let pixel = settings.viewport.zw + settings.quad.zw + corner * settings.quad.xy;
    let ndc = vec2f(pixel.x / settings.viewport.x * 2 - 1, 1 - pixel.y / settings.viewport.y * 2);
    var out: Vertex;
    out.position = vec4f(ndc, 0, 1);
    out.uv = corner;
    return out;
}

@fragment fn fs(input: Vertex) -> @location(0) vec4f {
    let sample = textureSample(image, imageSampler, input.uv);
    if (settings.color.a < 0.5) {
        let size = vec2f(textureDimensions(image));
        var blurred = 0.0;
        for (var y = -3; y <= 3; y++) {
            for (var x = -3; x <= 3; x++) {
                let offset = vec2f(f32(x), f32(y)) * 5.0 / size;
                blurred += textureSample(image, imageSampler, input.uv + offset).a;
            }
        }
        let alpha = blurred / 49.0 * settings.color.a;
        return vec4f(0, 0, 0, alpha);
    }
    let alpha = sample.a * settings.color.a;
    return vec4f(sample.rgb * alpha * settings.color.rgb, alpha);
}
`;

type Renderer = {
    encode(frame: OverlayFrame): void;
    destroy(): void;
};

/** Draws the beta mark into the WebGPU swapchain after tonemapping. */
export function createBetaWatermark(url: string): Renderer {
    let bitmap: ImageBitmap | null = null;
    let load: Promise<void> | null = null;
    let failed = false;
    let device: GPUDevice | null = null;
    let texture: GPUTexture | null = null;
    let sampler: GPUSampler | null = null;
    let shadowUniform: GPUBuffer | null = null;
    let mainUniform: GPUBuffer | null = null;
    let pipeline: GPURenderPipeline | null = null;
    let shadowGroup: GPUBindGroup | null = null;
    let mainGroup: GPUBindGroup | null = null;
    let format: GPUTextureFormat | null = null;

    const start = () => {
        if (load || bitmap || failed) return;
        load = fetch(url, { credentials: 'same-origin' })
            .then((response) => {
                if (!response.ok) throw new Error(`watermark: HTTP ${response.status}`);
                return response.blob();
            })
            .then(async (blob) => {
                bitmap = await createImageBitmap(blob);
            })
            .catch((error: unknown) => {
                failed = true;
                console.warn('beta watermark unavailable', error);
            });
    };

    const prepare = (frame: OverlayFrame) => {
        if (!bitmap) return false;
        if (
            device === frame.device &&
            format === frame.format &&
            texture &&
            pipeline &&
            shadowGroup &&
            mainGroup
        )
            return true;
        texture?.destroy();
        device = frame.device;
        format = frame.format;
        texture = device.createTexture({
            label: 'World beta watermark',
            size: [bitmap.width, bitmap.height, 1],
            format: 'rgba8unorm',
            usage:
                GPUTextureUsage.TEXTURE_BINDING |
                GPUTextureUsage.COPY_DST |
                GPUTextureUsage.RENDER_ATTACHMENT,
        });
        device.queue.copyExternalImageToTexture(
            { source: bitmap },
            { texture },
            [bitmap.width, bitmap.height],
        );
        sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
        shadowUniform = device.createBuffer({
            label: 'World beta watermark shadow uniforms',
            size: 48,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        mainUniform = device.createBuffer({
            label: 'World beta watermark uniforms',
            size: 48,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        const module = device.createShaderModule({ label: 'World beta watermark shader', code: shader });
        pipeline = device.createRenderPipeline({
            label: 'World beta watermark',
            layout: 'auto',
            vertex: { module, entryPoint: 'vs' },
            fragment: {
                module,
                entryPoint: 'fs',
                targets: [{
                    format,
                    blend: {
                        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
                        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
                    },
                }],
            },
        });
        const layout = pipeline.getBindGroupLayout(0);
        const imageView = texture.createView();
        const makeGroup = (buffer: GPUBuffer) =>
            device!.createBindGroup({
                layout,
                entries: [
                    { binding: 0, resource: { buffer } },
                    { binding: 1, resource: sampler! },
                    { binding: 2, resource: imageView },
                ],
            });
        shadowGroup = makeGroup(shadowUniform);
        mainGroup = makeGroup(mainUniform);
        return true;
    };

    const draw = (
        frame: OverlayFrame,
        offsetX: number,
        offsetY: number,
        color: readonly [number, number, number, number],
        uniform: GPUBuffer,
        group: GPUBindGroup,
    ) => {
        if (!device || !pipeline) return;
        const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
        const width = Math.min(180 * dpr, frame.width * 0.24);
        const height = width * (bitmap!.height / bitmap!.width);
        const margin = 22 * dpr;
        device.queue.writeBuffer(uniform, 0, new Float32Array([
            frame.width,
            frame.height,
            frame.width - width - margin,
            frame.height - height - margin,
            width,
            height,
            offsetX,
            offsetY,
            ...color,
        ]));
        const pass = frame.encoder.beginRenderPass({
            label: 'World beta watermark',
            colorAttachments: [{ view: frame.target, loadOp: 'load', storeOp: 'store' }],
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.draw(6);
        pass.end();
    };

    return {
        encode(frame) {
            start();
            if (!prepare(frame)) return;
            // The source mark already contains a blurred drop shadow. Keep a
            // second in-place pass subtle so the badge stays readable over sky
            // and bright interiors without becoming an opaque black plate.
            draw(frame, 0, 0, [0, 0, 0, 0.35], shadowUniform!, shadowGroup!);
            draw(frame, 0, 0, [1, 1, 1, 0.88], mainUniform!, mainGroup!);
        },
        destroy() {
            texture?.destroy();
            shadowUniform?.destroy();
            mainUniform?.destroy();
            bitmap?.close();
            bitmap = null;
            texture = null;
            shadowUniform = null;
            mainUniform = null;
            shadowGroup = null;
            mainGroup = null;
            pipeline = null;
        },
    };
}
