import type { OverlayFrame } from '@endfield/noclip-viewer/host';
import compositeShader from './route-composite.wgsl?raw';

/** Each line instance occupies five vec4s. Merge overlapping caps by maximum coverage. */
export function createLineLayer(
    device: GPUDevice,
    format: GPUTextureFormat,
    label: string,
    shader: string,
    count: number,
    uniformBytes: number,
) {
    const module = device.createShaderModule({
        label,
        code: shader,
    });
    const pipeline = device.createRenderPipeline({
        label,
        layout: 'auto',
        vertex: {
            module,
            entryPoint: 'vs',
            buffers: [
                {
                    arrayStride: 80,
                    stepMode: 'instance',
                    attributes: [
                        { shaderLocation: 0, offset: 0, format: 'float32x4' },
                        { shaderLocation: 1, offset: 16, format: 'float32x4' },
                        { shaderLocation: 2, offset: 32, format: 'float32x4' },
                        { shaderLocation: 3, offset: 48, format: 'float32x4' },
                        { shaderLocation: 4, offset: 64, format: 'float32x4' },
                    ],
                },
            ],
        },
        fragment: {
            module,
            entryPoint: 'fs',
            targets: [
                {
                    format: 'rgba8unorm',
                    blend: {
                        color: {
                            operation: 'max',
                            srcFactor: 'one',
                            dstFactor: 'one',
                        },
                        alpha: {
                            operation: 'max',
                            srcFactor: 'one',
                            dstFactor: 'one',
                        },
                    },
                },
            ],
        },
    });
    const compositeModule = device.createShaderModule({
        code: compositeShader,
    });
    const composite = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: compositeModule, entryPoint: 'vs' },
        fragment: {
            module: compositeModule,
            entryPoint: 'fs',
            targets: [
                {
                    format,
                    blend: {
                        color: {
                            srcFactor: 'one',
                            dstFactor: 'one-minus-src-alpha',
                        },
                        alpha: {
                            srcFactor: 'one',
                            dstFactor: 'one-minus-src-alpha',
                        },
                    },
                },
            ],
        },
    });
    let layer: GPUTexture | undefined,
        layerView: GPUTextureView,
        compositeGroup: GPUBindGroup;
    const vertices = device.createBuffer({
        label: 'Line segments',
        size: Math.max(80, count * 80),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    const uniforms = device.createBuffer({
        label: 'Line viewport',
        size: uniformBytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    let depth: GPUTextureView | undefined, group: GPUBindGroup;
    let size = 0;
    return {
        upload(data: Float32Array<ArrayBuffer>) {
            size = data.length / 20;
            if (size) device.queue.writeBuffer(vertices, 0, data);
        },
        encode(frame: OverlayFrame, settings: Float32Array<ArrayBuffer>) {
            if (!size) return;
            device.queue.writeBuffer(uniforms, 0, settings);
            if (depth !== frame.depth) {
                depth = frame.depth;
                group = device.createBindGroup({
                    layout: pipeline.getBindGroupLayout(0),
                    entries: [
                        { binding: 0, resource: { buffer: uniforms } },
                        { binding: 1, resource: depth },
                    ],
                });
            }
            if (
                !layer ||
                layer.width !== frame.width ||
                layer.height !== frame.height
            ) {
                layer?.destroy();
                layer = device.createTexture({
                    label: 'Line coverage',
                    size: [frame.width, frame.height],
                    format: 'rgba8unorm',
                    usage:
                        GPUTextureUsage.RENDER_ATTACHMENT |
                        GPUTextureUsage.TEXTURE_BINDING,
                });
                layerView = layer.createView();
                compositeGroup = device.createBindGroup({
                    layout: composite.getBindGroupLayout(0),
                    entries: [{ binding: 0, resource: layerView }],
                });
            }
            const pass = frame.encoder.beginRenderPass({
                label: 'Line overlay',
                colorAttachments: [
                    {
                        view: layerView,
                        loadOp: 'clear',
                        storeOp: 'store',
                        clearValue: [0, 0, 0, 0],
                    },
                ],
            });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            pass.setVertexBuffer(0, vertices);
            pass.draw(6, size);
            pass.end();
            const resolve = frame.encoder.beginRenderPass({
                label: 'Line composite',
                colorAttachments: [
                    { view: frame.target, loadOp: 'load', storeOp: 'store' },
                ],
            });
            resolve.setPipeline(composite);
            resolve.setBindGroup(0, compositeGroup);
            resolve.draw(3);
            resolve.end();
        },
        destroy(this: void) {
            layer?.destroy();
            vertices.destroy();
            uniforms.destroy();
        },
    };
}
