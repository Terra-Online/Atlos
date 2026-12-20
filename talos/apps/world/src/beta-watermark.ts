import type { OverlayFrame } from '@endfield/noclip-viewer/host';
import betaUrl from './assets/downloads/beta.svg?url';

const BLUR = 15;
const OFFSET_Y = 4;
// Canvas shadowBlur is twice the Gaussian sigma. Give both axes four
// standard deviations and reserve the downward displacement separately.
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
    canvas.height = height + 2 * pad + Math.ceil(OFFSET_Y * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.shadowColor = '#000';
    ctx.shadowBlur = BLUR * scale;
    ctx.shadowOffsetY = OFFSET_Y * scale;
    ctx.drawImage(image, pad, pad, width, height);
    return canvas;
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
        encode(frame: OverlayFrame) {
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
                const canvas = rasterize(image, width, scale);
                if (!canvas) return;
                badge?.texture.destroy();
                const texture = device.createTexture({
                    label: 'World beta watermark',
                    size: [canvas.width, canvas.height],
                    format: 'rgba8unorm',
                    usage:
                        GPUTextureUsage.TEXTURE_BINDING |
                        GPUTextureUsage.COPY_DST |
                        GPUTextureUsage.RENDER_ATTACHMENT,
                });
                device.queue.copyExternalImageToTexture(
                    { source: canvas },
                    { texture, premultipliedAlpha: true },
                    [canvas.width, canvas.height],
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
            const pass = frame.encoder.beginRenderPass({
                label: 'World beta watermark',
                colorAttachments: [
                    { view: frame.target, loadOp: 'load', storeOp: 'store' },
                ],
            });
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
            pass.end();
        },
        destroy() {
            resize.disconnect();
            badge?.texture.destroy();
        },
    };
}
