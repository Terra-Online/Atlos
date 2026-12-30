import { Bindings, fullScreen, Program, type Programs } from './program.ts';
import type { Stage } from './shader.ts';
import type { View } from './texture.ts';

// Four outputs suffice without reducing any channel's precision. The two
// half pairs of HDR emission, one mip feedback word and the half velocity
// pair exactly fill RGBA32UI. Keep normals, material and albedo untouched.
function compact(source: string) {
    let count = 0;
    const code = source.replace(
        /layout\(location = ([045])\) out (u?vec4 _fs2p_location\1;)/g,
        (_, _location, declaration: string) => {
            count++;
            return declaration;
        },
    );
    if (count !== 3) throw new Error('Unexpected World G-buffer outputs');
    return code.replace('void main()', 'void worldSurface()') + `
layout(location = 0) out highp uvec4 worldPacked;
void main() {
    worldSurface();
    worldPacked = uvec4(packHalf2x16(_fs2p_location0.xy), packHalf2x16(_fs2p_location0.zw),
                        _fs2p_location4.x, packHalf2x16(_fs2p_location5.xy));
}
`;
}

const unpack = `#version 300 es
precision highp float;
precision highp int;
uniform highp usampler2D worldPacked;
layout(location = 0) out vec4 emission;
layout(location = 1) out uint feedback;
layout(location = 2) out vec2 velocity;
void main() {
    uvec4 bits = texelFetch(worldPacked, ivec2(gl_FragCoord.xy), 0);
    emission = vec4(unpackHalf2x16(bits.x), unpackHalf2x16(bits.y));
    feedback = bits.z;
    velocity = unpackHalf2x16(bits.w);
}`;

/** Only devices exposing fewer than six outputs need this pass. */
export class GBuffer {
    readonly #stages = new WeakMap<Stage, Stage>();
    readonly #resolve: Program;
    readonly #bindings = new Bindings();
    #packed?: View;
    #source?: WebGLUniformLocation | null;

    constructor(programs: Programs) {
        this.#resolve = new Program(programs, fullScreen, unpack, []);
    }

    fragment(stage: Stage): Stage {
        let packed = this.#stages.get(stage);
        if (!packed) {
            packed = { ...stage, code: compact(stage.code) };
            this.#stages.set(stage, packed);
        }
        return packed;
    }

    attachments(colors: View[]) {
        const { width, height } = colors[0].image;
        if (this.#packed?.image.width !== width || this.#packed.image.height !== height) {
            this.#packed?.image.destroy();
            this.#packed = this.#resolve.owner.images.create({
                size: [width, height], format: 'rgba32uint',
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
            }).createView();
        }
        return [this.#packed, colors[1], colors[2], colors[3]];
    }

    resolve(targets: View[]) {
        const { gl, images } = this.#resolve.owner;
        const source = this.#packed!;
        this.#resolve.bind(this.#bindings);
        if (this.#source === undefined) {
            this.#source = gl.getUniformLocation(this.#resolve.handle, 'worldPacked');
            gl.uniform1i(this.#source, 1);
        }
        images.bind(1, source, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, images.frame([targets[0], targets[4], targets[5]]));
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.BLEND);
        gl.disable(gl.CULL_FACE);
        gl.colorMask(true, true, true, true);
        gl.viewport(0, 0, source.image.width, source.image.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
}
