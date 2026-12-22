import type { OverlayFrame } from '@endfield/noclip-viewer/host';
import betaUrl from './assets/downloads/beta.svg?url';

const BLUR = 6;
// Canvas shadowBlur is twice the Gaussian sigma. Keep four standard
// deviations of transparent padding on every side.
const PAD = 2 * BLUR;

const shader = /* wgsl */ `
@group(0) @binding(0) var image: texture_2d<f32>;

struct Vertex {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) index: u32) -> Vertex {
    let corner = vec2f(f32(index & 1u), f32(index >> 1u));
    return Vertex(vec4f(corner * vec2f(2, -2) + vec2f(-1, 1), 0, 1), corner);
}

@fragment fn fs(input: Vertex) -> @location(0) vec4f {
    return textureLoad(image, vec2i(input.uv * vec2f(textureDimensions(image))), 0);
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

/** Composite the entire badge once at output resolution, including BETA BY. */
function rasterize(image: HTMLImageElement, width: number, scale: number) {
    const height = Math.round(
        (width * image.naturalHeight) / image.naturalWidth,
    );
    const pad = Math.ceil(PAD * scale);
    const canvas = document.createElement('canvas');
    canvas.width = width + 2 * pad;
    canvas.height = height + 2 * pad;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.shadowColor = '#000';
    ctx.shadowBlur = BLUR * scale;
    ctx.drawImage(image, pad, pad, width, height);
    // Avoid importing a compositor-owned texture on hybrid GPUs. Canvas
    // readback is straight alpha, while the overlay blends premultiplied RGB.
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const rgba = pixels.data;
    for (let i = 0; i < rgba.length; i += 4) {
        const alpha = rgba[i + 3] / 255;
        rgba[i] *= alpha;
        rgba[i + 1] *= alpha;
        rgba[i + 2] *= alpha;
    }
    return pixels;
}

/** Keep the mark in the captured WebGPU frame even when the HUD is hidden. */
export function createBetaWatermark(bar: HTMLElement | null) {
    const image = new Image();
    image.src = betaUrl;
    let gpu:
        | {
              device: GPUDevice;
              format: GPUTextureFormat;
              pipeline: GPURenderPipeline;
          }
        | undefined;
    let badge:
        | {
              texture: GPUTexture;
              group: GPUBindGroup;
              width: number;
              scale: number;
          }
        | undefined;
    let barWidth = 0;
    let barHeight = 0;
    const resize = new ResizeObserver(() => {
        barWidth = bar?.offsetWidth ?? 0;
        barHeight = bar?.offsetHeight ?? 0;
    });
    if (bar) resize.observe(bar);

    return {
        encode(
            this: void,
            pass: GPURenderPassEncoder,
            frame: Pick<OverlayFrame, 'device' | 'format' | 'width' | 'height'>,
        ) {
            if (!image.complete || !image.naturalWidth) return;
            const scale = frame.width / window.innerWidth;
            const width = Math.round(Math.min(180 * scale, frame.width * 0.24));
            if (width < 1) return;
            const { device, format } = frame;
            if (gpu?.device !== device || gpu.format !== format) {
                badge?.texture.destroy();
                badge = undefined;
                gpu = {
                    device,
                    format,
                    pipeline: createPipeline(device, format),
                };
            }
            if (badge?.width !== width || badge.scale !== scale) {
                const pixels = rasterize(image, width, scale);
                if (!pixels) return;
                badge?.texture.destroy();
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
                    layout: gpu.pipeline.getBindGroupLayout(0),
                    entries: [{ binding: 0, resource: texture.createView() }],
                });
                badge = { texture, group, width, scale };
            }

            const { width: w, height: h } = badge.texture;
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
            pass.setPipeline(gpu.pipeline);
            pass.setBindGroup(0, badge.group);
            pass.draw(4);
        },
        destroy() {
            resize.disconnect();
            badge?.texture.destroy();
        },
    };
}
