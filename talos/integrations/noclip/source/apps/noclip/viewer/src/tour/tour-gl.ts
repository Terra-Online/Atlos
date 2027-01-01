/**
 * zero-dependency WebGL2 renderer for 360° cubemap panoramas with per-pixel 6-DoF inverse-depth raymarching.
 * draws a fullscreen quad: at zero offset it samples the 3×2 cubemap atlas directly with zero geometric
 * distortion; when the camera shifts locally (WASD/QE), it raymarches the inverse-depth atlas per pixel so
 * foreground silhouettes stay crisp without coarse-mesh faceting.
 *
 * @module
 */

import type { Vec3 } from '@endfield/noclip-format/values';

import { cameraBasis } from './tour-math.ts';

const VERTEX_SHADER = `#version 300 es
precision highp float;

const vec2 POS[3] = vec2[3](
	vec2(-1.0, -1.0),
	vec2( 3.0, -1.0),
	vec2(-1.0,  3.0)
);

out vec2 vNdc;

void main() {
	vNdc = POS[gl_VertexID];
	gl_Position = vec4(vNdc, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform vec3 uForward;
uniform vec3 uRight;
uniform vec3 uUp;
uniform vec3 uOffset;
uniform float uFaceSize;
uniform float uHasDepth;
uniform float uDepthNear;
uniform float uDepthFar;
uniform float uParallaxRadius;
uniform float uOpacity;
uniform sampler2D uColorTex;
uniform sampler2D uDepthTex;

in vec2 vNdc;
out vec4 outColor;

vec2 dirToAtlasUv(vec3 d) {
	vec3 ad = abs(d);
	float col;
	float row;
	float u;
	float v;
	if (ad.x >= ad.y && ad.x >= ad.z) {
		if (d.x >= 0.0) {
			col = 0.0; row = 0.0; u = -d.z / ad.x; v = d.y / ad.x;
		} else {
			col = 1.0; row = 0.0; u = d.z / ad.x; v = d.y / ad.x;
		}
	} else if (ad.y >= ad.x && ad.y >= ad.z) {
		if (d.y >= 0.0) {
			col = 2.0; row = 0.0; u = d.x / ad.y; v = -d.z / ad.y;
		} else {
			col = 0.0; row = 1.0; u = d.x / ad.y; v = d.z / ad.y;
		}
	} else {
		if (d.z >= 0.0) {
			col = 1.0; row = 1.0; u = d.x / ad.z; v = d.y / ad.z;
		} else {
			col = 2.0; row = 1.0; u = -d.x / ad.z; v = d.y / ad.z;
		}
	}
	float inset = 0.5 / max(uFaceSize, 1.0);
	float tx = clamp(u * 0.5 + 0.5, inset, 1.0 - inset);
	float ty = clamp(0.5 - v * 0.5, inset, 1.0 - inset);
	return vec2((col + tx) / 3.0, (row + ty) / 2.0);
}

float sampleDepth(vec3 dir) {
	float encoded = texture(uDepthTex, dirToAtlasUv(dir)).r;
	if (encoded <= 0.012) {
		return uDepthFar;
	}
	float invDist = pow(encoded, 2.2);
	return clamp(uDepthNear / max(invDist, 1e-5), uDepthNear, uDepthFar);
}

void main() {
	vec3 ray = normalize(uForward + vNdc.x * uRight + vNdc.y * uUp);
	vec3 sampleDir = ray;
	if (uHasDepth > 0.5 && dot(uOffset, uOffset) > 1e-6) {
		float tMin = max(0.35, length(uOffset) * 0.25);
		float tMax = min(uDepthFar, max(120.0, uParallaxRadius * 24.0));
		float prevT = tMin;
		float hitT = -1.0;
		const int STEPS = 36;
		for (int i = 1; i <= STEPS; i++) {
			float f = float(i) / float(STEPS);
			// quadratic spacing concentrates samples on near/mid foreground geometry
			float t = mix(tMin, tMax, f * f);
			vec3 p = uOffset + ray * t;
			float lenP = length(p);
			float surfD = sampleDepth(p / max(lenP, 1e-5));
			if (lenP >= surfD) {
				hitT = t;
				break;
			}
			prevT = t;
		}
		if (hitT > 0.0) {
			float lo = prevT;
			float hi = hitT;
			for (int j = 0; j < 6; j++) {
				float mid = 0.5 * (lo + hi);
				vec3 p = uOffset + ray * mid;
				float lenP = length(p);
				if (lenP >= sampleDepth(p / max(lenP, 1e-5))) {
					hi = mid;
				} else {
					lo = mid;
				}
			}
			sampleDir = normalize(uOffset + ray * hi);
		}
	}
	vec3 rgb = texture(uColorTex, dirToAtlasUv(sampleDir)).rgb;
	outColor = vec4(rgb * uOpacity, 1.0);
}
`;

const compileShader = (gl: WebGL2RenderingContext, type: number, source: string): WebGLShader => {
	const shader = gl.createShader(type);
	if (shader === null) {
		throw new Error('failed to allocate WebGL2 shader');
	}
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		const log = gl.getShaderInfoLog(shader) ?? 'unknown shader error';
		gl.deleteShader(shader);
		throw new Error(`tour shader compile failed: ${log}`);
	}
	return shader;
};

const createTexture = (gl: WebGL2RenderingContext): WebGLTexture => {
	const tex = gl.createTexture();
	if (tex === null) {
		throw new Error('failed to allocate WebGL2 texture');
	}
	gl.bindTexture(gl.TEXTURE_2D, tex);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	return tex;
};

/** WebGL2 renderer that draws a 3×2 cubemap colour atlas with per-pixel 6-DoF inverse-depth raymarching */
export class TourRenderer {
	readonly #gl: WebGL2RenderingContext;
	readonly #program: WebGLProgram;
	readonly #vao: WebGLVertexArrayObject;
	readonly #colorTex: WebGLTexture;
	readonly #depthTex: WebGLTexture;
	readonly #uForward: WebGLUniformLocation | null;
	readonly #uRight: WebGLUniformLocation | null;
	readonly #uUp: WebGLUniformLocation | null;
	readonly #uOffset: WebGLUniformLocation | null;
	readonly #uFaceSize: WebGLUniformLocation | null;
	readonly #uHasDepth: WebGLUniformLocation | null;
	readonly #uDepthNear: WebGLUniformLocation | null;
	readonly #uDepthFar: WebGLUniformLocation | null;
	readonly #uParallaxRadius: WebGLUniformLocation | null;
	readonly #uOpacity: WebGLUniformLocation | null;
	readonly #uColorTex: WebGLUniformLocation | null;
	readonly #uDepthTex: WebGLUniformLocation | null;
	#hasDepth = false;
	#depthNear = 1;
	#depthFar = 2000;
	#faceSize = 1024;
	#parallaxRadius = 4;

	/**
	 * @param canvas target canvas element
	 * @throws {Error} when WebGL2 is unavailable or shader compilation fails
	 */
	constructor(canvas: HTMLCanvasElement) {
		const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false });
		if (gl === null) {
			throw new Error('WebGL2 is required for panoramic tour mode');
		}
		this.#gl = gl;
		const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
		const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
		const program = gl.createProgram();
		if (program === null) {
			throw new Error('failed to create WebGL2 program');
		}
		gl.attachShader(program, vs);
		gl.attachShader(program, fs);
		gl.linkProgram(program);
		gl.deleteShader(vs);
		gl.deleteShader(fs);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
			const log = gl.getProgramInfoLog(program) ?? 'unknown link error';
			gl.deleteProgram(program);
			throw new Error(`tour shader link failed: ${log}`);
		}
		this.#program = program;
		this.#uForward = gl.getUniformLocation(program, 'uForward');
		this.#uRight = gl.getUniformLocation(program, 'uRight');
		this.#uUp = gl.getUniformLocation(program, 'uUp');
		this.#uOffset = gl.getUniformLocation(program, 'uOffset');
		this.#uFaceSize = gl.getUniformLocation(program, 'uFaceSize');
		this.#uHasDepth = gl.getUniformLocation(program, 'uHasDepth');
		this.#uDepthNear = gl.getUniformLocation(program, 'uDepthNear');
		this.#uDepthFar = gl.getUniformLocation(program, 'uDepthFar');
		this.#uParallaxRadius = gl.getUniformLocation(program, 'uParallaxRadius');
		this.#uOpacity = gl.getUniformLocation(program, 'uOpacity');
		this.#uColorTex = gl.getUniformLocation(program, 'uColorTex');
		this.#uDepthTex = gl.getUniformLocation(program, 'uDepthTex');

		const vao = gl.createVertexArray();
		if (vao === null) {
			throw new Error('failed to allocate WebGL2 vertex array');
		}
		this.#vao = vao;
		this.#colorTex = createTexture(gl);
		this.#depthTex = createTexture(gl);
		gl.bindTexture(gl.TEXTURE_2D, this.#colorTex);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
		gl.bindTexture(gl.TEXTURE_2D, this.#depthTex);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
	}

	/**
	 * uploads a decoded probe colour atlas and optional inverse-depth atlas to GPU textures.
	 *
	 * @param probe decoded probe bitmaps and depth range parameters
	 */
	setProbe(probe: {
		color: ImageBitmap;
		depth: ImageBitmap | null;
		faceSize: number;
		depthNear: number;
		depthFar: number;
		parallaxRadius: number;
	}): void {
		const gl = this.#gl;
		this.#faceSize = probe.faceSize;
		this.#parallaxRadius = probe.parallaxRadius;
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
		gl.bindTexture(gl.TEXTURE_2D, this.#colorTex);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, probe.color);
		if (probe.depth !== null) {
			gl.bindTexture(gl.TEXTURE_2D, this.#depthTex);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, probe.depth);
			this.#hasDepth = true;
		} else {
			this.#hasDepth = false;
		}
		this.#depthNear = probe.depthNear;
		this.#depthFar = probe.depthFar;
	}

	/**
	 * renders one frame of the active probe from the given local 6-DoF offset and orientation.
	 *
	 * @param view camera state and fade opacity
	 */
	render(view: {
		width: number;
		height: number;
		offset: Vec3;
		yaw: number;
		pitch: number;
		fovY: number;
		opacity: number;
	}): void {
		const gl = this.#gl;
		gl.viewport(0, 0, view.width, view.height);
		const aspect = Math.max(view.width, 1) / Math.max(view.height, 1);
		const tanHalf = Math.tan(view.fovY / 2);
		const { forward, right, up } = cameraBasis(view.yaw, view.pitch);

		gl.useProgram(this.#program);
		gl.uniform3f(this.#uForward, forward[0], forward[1], forward[2]);
		gl.uniform3f(this.#uRight, right[0] * aspect * tanHalf, right[1] * aspect * tanHalf, right[2] * aspect * tanHalf);
		gl.uniform3f(this.#uUp, up[0] * tanHalf, up[1] * tanHalf, up[2] * tanHalf);
		gl.uniform3f(this.#uOffset, view.offset[0], view.offset[1], view.offset[2]);
		gl.uniform1f(this.#uFaceSize, this.#faceSize);
		gl.uniform1f(this.#uHasDepth, this.#hasDepth ? 1 : 0);
		gl.uniform1f(this.#uDepthNear, this.#depthNear);
		gl.uniform1f(this.#uDepthFar, this.#depthFar);
		gl.uniform1f(this.#uParallaxRadius, this.#parallaxRadius);
		gl.uniform1f(this.#uOpacity, view.opacity);

		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, this.#colorTex);
		gl.uniform1i(this.#uColorTex, 0);

		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, this.#depthTex);
		gl.uniform1i(this.#uDepthTex, 1);

		gl.bindVertexArray(this.#vao);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		gl.bindVertexArray(null);
	}

	/** releases all WebGL2 resources */
	dispose(): void {
		const gl = this.#gl;
		gl.deleteTexture(this.#colorTex);
		gl.deleteTexture(this.#depthTex);
		gl.deleteVertexArray(this.#vao);
		gl.deleteProgram(this.#program);
	}
}
