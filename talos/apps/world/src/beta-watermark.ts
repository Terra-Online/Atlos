import type { OverlayFrame } from '@endfield/noclip-viewer/host';
import type { loadBadge } from './beta-pixels';

type Badge = Awaited<ReturnType<typeof loadBadge>>;
let source: Promise<Badge> | undefined;

const shader = /* wgsl */ `
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;

struct Vertex {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) index: u32) -> Vertex {
    let corner = vec2f(f32(index & 1u), f32(index >> 1u));
    return Vertex(vec4f(corner * vec2f(2, -2) + vec2f(-1, 1), 0, 1), corner);
}

@fragment fn fs(input: Vertex) -> @location(0) vec4f {
    return textureSample(image, linear, input.uv);
}
`;

function createPipeline(device: GPUDevice, format: GPUTextureFormat) {
    const label = 'World beta watermark';
    const module = device.createShaderModule({ label, code: shader });
    const blend = {
        srcFactor: 'one',
        dstFactor: 'one-minus-src-alpha',
    } as const;
    return device.createRenderPipeline({
        label,
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        primitive: { topology: 'triangle-strip' },
        fragment: {
            module,
            entryPoint: 'fs',
            targets: [{ format, blend: { color: blend, alpha: blend } }],
        },
    });
}

/** Keep the mark in the captured WebGPU frame even when the HUD is hidden. */
export function createBetaWatermark(bar: HTMLElement | null) {
    let pixels: Badge | undefined;
    source ??= import('./beta-pixels').then(({ loadBadge }) => loadBadge());
    void source.then(
        data => { pixels = data; },
        () => { source = undefined; },
    );
    let badge: {
        device: GPUDevice;
        format: GPUTextureFormat;
        texture: GPUTexture;
        pipeline: GPURenderPipeline;
        group: GPUBindGroup;
    } | undefined;
    let barWidth = 0;
    let barHeight = 0;
    const resize = new ResizeObserver(([entry]) => {
        // Reading offsets during delivery can force a second layout in WebKit.
        // Keep the bar's padding and border in the watermark clearance.
        const box = entry.borderBoxSize[0];
        barWidth = Math.round(box.inlineSize);
        barHeight = Math.round(box.blockSize);
    });
    if (bar) resize.observe(bar, { box: 'border-box' });

    return {
        encode(
            this: void,
            pass: GPURenderPassEncoder,
            frame: Pick<OverlayFrame, 'device' | 'format' | 'width' | 'height'>,
        ) {
            if (!pixels) return;
            const scale = frame.width / window.innerWidth;
            const width = Math.round(Math.min(180 * scale, frame.width * 0.24));
            if (width < 1) return;
            const { device, format } = frame;
            if (badge?.device !== device || badge.format !== format) {
                badge?.texture.destroy();
                const pipeline = createPipeline(device, format);
                const texture = device.createTexture({
                    label: 'World beta watermark',
                    size: [pixels.width, pixels.height],
                    format: 'rgba8unorm',
                    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
                });
                device.queue.writeTexture(
                    { texture },
                    pixels.data,
                    { bytesPerRow: pixels.width * 4 },
                    [pixels.width, pixels.height],
                );
                const group = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: texture.createView() },
                        { binding: 1, resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }) },
                    ],
                });
                badge = { device, format, texture, group, pipeline };
            }

            const pad = Math.ceil(pixels.pad * scale / pixels.scale);
            const w = width + 2 * pad;
            const h = Math.round(width * (pixels.height - 2 * pixels.pad) /
                (pixels.width - 2 * pixels.pad)) + 2 * pad;
            const clearance = (frame.width - barWidth * scale) / 2;
            const bottom =
                barWidth && clearance < w
                    ? Math.ceil((barHeight + 10) * scale)
                    : 0;
            if (w > frame.width || h + bottom > frame.height) return;
            pass.setViewport(
                frame.width - w,
                frame.height - h - bottom,
                w,
                h,
                0,
                1,
            );
            pass.setPipeline(badge.pipeline);
            pass.setBindGroup(0, badge.group);
            pass.draw(4);
        },
        destroy() {
            resize.disconnect();
            badge?.texture.destroy();
        },
    };
}
