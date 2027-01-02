import { AnimationKind, decodeAnimationBlob } from '@atlos/world-format/animation';
import {
	AvifChannelKind,
	AvifTextureFlags,
	AvifTextureMode,
	decodeHdrLogRgbToRgb9e5,
	generateRgbaMipChain,
	parseAvifTexture,
	rgbaMipChainBytes,
} from '@atlos/world-format/avif-texture';
import { decodeBc7 } from '@atlos/world-format/bc7-planes';
import { BlobCodec } from '@atlos/world-format/blobs';
import { unpackColourMips } from '@atlos/world-format/colour-layer';
import { decodeFoliageBlock } from '@atlos/world-format/foliage';
import {
	decodeGeometryBlob,
	GEOMETRY_VERTEX_FORMATS,
	type GeometryBlob,
	GeometryFlags,
	type GeometryStream,
	GeometryStreamFlags,
	GeometryVertexFormat,
	type SkinAnimation,
	VertexAttribute,
} from '@atlos/world-format/geometry';
import { decodeInstanceBlock } from '@atlos/world-format/instances';
import { probePlanes } from '@atlos/world-format/probe-planes';
import { decodeHeightPage, decodeSplatPage, decodeSurfacePage } from '@atlos/world-format/terrain';

import { MeshoptDecoder } from 'meshoptimizer/decoder';

import { buildFoliageRows } from '../content/foliage-rows.ts';
import { splatIndex } from '../content/splat-index.ts';
import { buildInstanceRows } from '../content/instance-rows.ts';
import { buildRowBounds } from '../content/row-groups.ts';

import { expandBlocks } from './block-texture.ts';
import type {
	DecodedGeometry,
	DecodedSkin,
	DecodeRequest,
	DecodeResponse,
	UvTransform,
} from './decode-protocol.ts';
import { decompressZstd, zstdReady } from './zstd.ts';

/** a request's blob with its codec undone */
interface Unwrapped {
	raw: Uint8Array<ArrayBuffer>;
	/** nothing else reads {@link raw}'s buffer, so it may be transferred */
	owned: boolean;
}

// Some browser privacy settings replace readback with synthetic pixels
// instead of throwing. Check a known pattern once, without retaining or
// reporting any canvas bytes. Use a worker-local AVIF decoder if it changes.
function nativePixels(): boolean {
	if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') return false;
	try {
		const ctx = new OffscreenCanvas(16, 16).getContext('2d', { willReadFrequently: true });
		if (!ctx) return false;
		const pattern = ctx.createImageData(16, 16);
		for (let i = 0; i < pattern.data.length; i += 4) {
			pattern.data[i] = i & 255;
			pattern.data[i + 1] = i >> 2;
			pattern.data[i + 3] = 255;
		}
		ctx.putImageData(pattern, 0, 0);
		return ctx.getImageData(0, 0, 16, 16).data.every((value, i) => value === pattern.data[i]);
	} catch {
		return false;
	}
}

let readable: boolean | undefined;
let avifCanvas: OffscreenCanvas | null = null;
let avifCtx: OffscreenCanvasRenderingContext2D | null = null;

const nativeAvif = async (copy: Uint8Array<ArrayBuffer>, expectedW: number, expectedH: number) => {
	const bitmap = await createImageBitmap(new Blob([copy], { type: 'image/avif' }), {
		colorSpaceConversion: 'none',
		premultiplyAlpha: 'none',
	});
	try {
		if (bitmap.width !== expectedW || bitmap.height !== expectedH) {
			throw new Error(`avif decoded ${bitmap.width}×${bitmap.height}, expected ${expectedW}×${expectedH}`);
		}
		if (avifCanvas === null || avifCtx === null) {
			avifCanvas = new OffscreenCanvas(expectedW, expectedH);
			avifCtx = avifCanvas.getContext('2d', { willReadFrequently: true });
		} else if (avifCanvas.width !== expectedW || avifCanvas.height !== expectedH) {
			avifCanvas.width = expectedW;
			avifCanvas.height = expectedH;
		}
		if (avifCtx === null) {
			throw new Error('OffscreenCanvas 2D context unavailable for AVIF decode');
		}
		avifCtx.clearRect(0, 0, expectedW, expectedH);
		avifCtx.drawImage(bitmap, 0, 0);
		return avifCtx.getImageData(0, 0, expectedW, expectedH).data;
	} finally {
		bitmap.close();
	}
};

const decodeAvifPixels = async (avifBytes: Uint8Array, expectedW: number, expectedH: number): Promise<Uint8ClampedArray> => {
	const copy = new Uint8Array(avifBytes);
	if (readable ??= nativePixels()) {
		try {
			return await nativeAvif(copy, expectedW, expectedH);
		} catch {
			// Some WebViews can read canvas pixels but reject AVIF bitmaps.
			// Only switch this worker after a successful decode of the same data.
		}
	}
	const { default: decode } = await import('@jsquash/avif/decode.js');
	const pixels = await decode(copy.buffer);
	if (!pixels || pixels.width !== expectedW || pixels.height !== expectedH) {
		throw new Error(`invalid AVIF image, expected ${expectedW}×${expectedH}`);
	}
	readable = false;
	avifCanvas = avifCtx = null;
	return pixels.data;
};

const decodeAvifContainer = async (stored: Uint8Array, expectedRawLength: number): Promise<Uint8Array<ArrayBuffer>> => {
	const parsed = parseAvifTexture(stored);
	const generateMips = (parsed.flags & AvifTextureFlags.GenerateMips) !== 0;
	const stride = parsed.flags & AvifTextureFlags.RedOnly ? 1 : 4;
	const texels = rgbaMipChainBytes(parsed.width, parsed.height, parsed.slices, parsed.levelCount) / 4;
	const expectedTotal = texels * stride;
	if (expectedTotal !== expectedRawLength) {
		throw new Error(`avif rawLength ${expectedRawLength} mismatches layout ${expectedTotal}`);
	}
	if (parsed.flags & AvifTextureFlags.StackedMips) {
		let height = 0;
		for (let i = 0; i < parsed.levelCount; i++) height += Math.max(1, parsed.height >> i);
		if (parsed.mode === AvifTextureMode.RgbPlusAlpha) {
			const [colour, mask] = parsed.levels[0];
			const rgb = await decodeAvifPixels(colour, parsed.width, height);
			const alpha = decompressZstd(mask, expectedTotal / 4);
			return unpackColourMips(rgb, alpha, parsed.width, parsed.height, parsed.levelCount);
		}
		if (parsed.mode !== AvifTextureMode.SplitChannels) throw new Error('unsupported stacked AVIF');
		const result = new Uint8Array(expectedTotal);
		for (const [channel, plane] of parsed.levels[0].entries()) {
			if (channel >= stride) break;
			if (plane.kind === AvifChannelKind.Constant) {
				for (let at = channel; at < expectedTotal; at += stride) result[at] = plane.value;
				continue;
			}
			// Decode serially to keep only one temporary RGBA canvas read per job.
			const pixels = await decodeAvifPixels(plane.data, parsed.width, height);
			let at = channel, src = 0;
			for (let level = 0; level < parsed.levelCount; level++) {
				const w = Math.max(1, parsed.width >> level);
				const h = Math.max(1, parsed.height >> level);
				for (let y = 0; y < h; y++, src += 4 * parsed.width) {
					for (let x = 0; x < w; x++, at += stride) result[at] = pixels[src + x * 4];
				}
			}
		}
		return result;
	}
	const decodeOneLevel = async (levelIndex: number): Promise<Uint8Array<ArrayBuffer>> => {
		const w = Math.max(1, parsed.width >> levelIndex);
		const h = Math.max(1, parsed.height >> levelIndex);
		const totalH = h * parsed.slices;
		const pixels = w * totalH;
		if (parsed.mode === AvifTextureMode.Rgba) {
			const rgba = await decodeAvifPixels(parsed.levels[levelIndex], w, totalH);
			const out = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength).slice();
			if ((parsed.flags & AvifTextureFlags.OpaqueAlpha) !== 0) {
				for (let i = 3; i < out.length; i += 4) {
					out[i] = 255;
				}
			}
			return out;
		}
		if (parsed.mode === AvifTextureMode.RgbPlusAlpha) {
			const [rgbBytes, alphaBytes] = parsed.levels[levelIndex];
			const [rgb, alpha] = await Promise.all([
				decodeAvifPixels(rgbBytes, w, totalH),
				decodeAvifPixels(alphaBytes, w, totalH),
			]);
			const out = new Uint8Array(pixels * 4);
			for (let p = 0; p < pixels; p++) {
				const i = p * 4;
				out[i] = rgb[i];
				out[i + 1] = rgb[i + 1];
				out[i + 2] = rgb[i + 2];
				out[i + 3] = alpha[i];
			}
			return out;
		}
		if (parsed.mode === AvifTextureMode.HdrLogRgb) {
			const lvl = parsed.levels[levelIndex];
			if (lvl.kind === 0) {
				if (lvl.data.length !== pixels * 3) throw new Error('invalid raw HDR level length');
				return decodeHdrLogRgbToRgb9e5(lvl.data, lvl.maxLog, pixels, 3);
			}
			const rgba = await decodeAvifPixels(lvl.data, w, totalH);
			return decodeHdrLogRgbToRgb9e5(rgba, lvl.maxLog, pixels, 4);
		}
		const channels = parsed.levels[levelIndex];
		const out = new Uint8Array(pixels * 4);
		for (let c = 0; c < 4; c++) {
			const ch = channels[c];
			if (ch.kind === AvifChannelKind.Constant) {
				for (let p = 0; p < pixels; p++) {
					out[p * 4 + c] = ch.value;
				}
			} else {
				// oxlint-disable-next-line eslint/no-await-in-loop -- reuses shared OffscreenCanvas sequentially
				const gray = await decodeAvifPixels(ch.data, w, totalH);
				for (let p = 0; p < pixels; p++) {
					out[p * 4 + c] = gray[p * 4];
				}
			}
		}
		return out;
	};

	if (generateMips) {
		const top = await decodeOneLevel(0);
		return generateRgbaMipChain(
			top,
			parsed.width,
			parsed.height,
			parsed.slices,
			parsed.levelCount,
			parsed.mode === AvifTextureMode.RgbPlusAlpha,
		);
	}
	if (parsed.levelCount === 1) {
		return decodeOneLevel(0);
	}
	const combined = new Uint8Array(expectedTotal);
	let at = 0;
	for (let l = 0; l < parsed.levelCount; l++) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- sequential level decode
		const levelBytes = await decodeOneLevel(l);
		combined.set(levelBytes, at);
		at += levelBytes.byteLength;
	}
	return combined;
};

const unwrapSync = (request: DecodeRequest, data: ArrayBuffer): { kind: 'ready'; unwrapped: Unwrapped } | { kind: 'avif'; stored: Uint8Array } => {
	const stored = new Uint8Array(data, request.offset, request.length);
	switch (request.codec) {
		case BlobCodec.None: {
			return { kind: 'ready', unwrapped: { raw: stored, owned: request.last } };
		}
		case BlobCodec.Zstd: {
			return { kind: 'ready', unwrapped: { raw: decompressZstd(stored, request.rawLength), owned: true } };
		}
		case BlobCodec.Bc7Planes: {
			return { kind: 'ready', unwrapped: { raw: decodeBc7(stored, request.rawLength, decompressZstd), owned: true } };
		}
		case BlobCodec.ProbePlanes: {
			if (request.kind !== 'irradiance' || stored.length < 2 || request.rawLength > 4 * 2 ** 20) {
				throw new Error('invalid lighting cell');
			}
			const planes = decompressZstd(stored.subarray(1), request.rawLength);
			return { kind: 'ready', unwrapped: { raw: probePlanes(planes, stored[0], true), owned: true } };
		}
		case BlobCodec.Avif: {
			// copy out synchronously before awaiting async createImageBitmap so later buffer releases cannot detach it
			return { kind: 'avif', stored: stored.slice() };
		}
		default: {
			throw new Error(`unknown blob codec ${String(request.codec)}`);
		}
	}
};

/** @returns the bytes' buffer if they span all of it, else a copy, so it can be transferred */
const ownBuffer = (bytes: Uint8Array<ArrayBuffer>): ArrayBuffer => {
	if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
		return bytes.buffer;
	}
	return bytes.slice().buffer;
};

/** the decoders compile their wasm asynchronously; requests wait for it */
const wasmReady = Promise.all([MeshoptDecoder.ready, zstdReady]);

const findStream = (blob: GeometryBlob, attribute: number): GeometryStream | undefined => {
	return blob.streams.find((candidate) => candidate.attribute === attribute);
};

/** @returns the stream's vertices in its stored format */
const decodeVertices = (blob: GeometryBlob, stream: GeometryStream): Uint8Array<ArrayBuffer> => {
	const size = GEOMETRY_VERTEX_FORMATS[stream.format].size;
	const target = new Uint8Array(blob.vertexCount * size);
	MeshoptDecoder.decodeVertexBuffer(target, blob.vertexCount, size, stream.data);
	return target;
};

/** @returns an attribute's vertices, which must be stored in `format`, or `null` if the mesh has none */
const decodeAttribute = (
	blob: GeometryBlob,
	attribute: number,
	format: GeometryVertexFormat,
): ArrayBuffer | null => {
	const stream = findStream(blob, attribute);
	if (stream === undefined) {
		return null;
	}
	if (stream.format !== format) {
		throw new Error(`geometry attribute ${attribute} has format ${stream.format}, expected ${format}`);
	}
	return decodeVertices(blob, stream).buffer;
};

/**
 * decodes the normals to plain `snorm16x2` octahedral pairs. the game's 10-bit normals are stored as their
 * integers with a dequantization scale, which is applied here so every mesh shares one vertex format
 */
const decodeNormals = (blob: GeometryBlob): ArrayBuffer | null => {
	const stream = findStream(blob, VertexAttribute.Normal);
	if (stream === undefined) {
		return null;
	}
	if (stream.format !== GeometryVertexFormat.Snorm16x2) {
		throw new Error(`geometry normals have format ${stream.format}, expected snorm16x2`);
	}
	const raw = decodeVertices(blob, stream);
	if ((stream.flags & GeometryStreamFlags.Dequantize) === 0) {
		return raw.buffer;
	}
	const values = new Int16Array(raw.buffer);
	for (let i = 0; i < values.length; i++) {
		const k = i & 1;
		const value = (stream.offset[k] + (values[i] / 32_767) * stream.scale[k]) * 32_767;
		values[i] = Math.max(-32_767, Math.min(32_767, Math.round(value)));
	}
	return raw.buffer;
};

type DecodedUvs = Pick<DecodedGeometry, 'uvs' | 'uvFormat' | 'uvTransforms'>;

const IDENTITY_UV: UvTransform = [1, 1, 0, 0];

/** one UV set as decoded, before both sets agree on a format */
interface UvSet {
	data: ArrayBuffer;
	format: 'unorm16x2' | 'float32x2';
	transform: UvTransform;
}

/**
 * decodes one UV set: 16-bit UVs as stored, with their dequantization (most meshes; the shader applies it),
 * and anything else as `float32x2`
 */
const decodeUvSet = (blob: GeometryBlob, attribute: number): UvSet | null => {
	const stream = findStream(blob, attribute);
	if (stream === undefined) {
		return null;
	}
	const raw = decodeVertices(blob, stream);
	if (stream.format === GeometryVertexFormat.Unorm16x2) {
		const dequantize = (stream.flags & GeometryStreamFlags.Dequantize) !== 0;
		return {
			data: ownBuffer(raw),
			format: 'unorm16x2',
			transform: dequantize
				? [stream.scale[0], stream.scale[1], stream.offset[0], stream.offset[1]]
				: IDENTITY_UV,
		};
	}
	const data = decodeFloatUvs(blob, stream, raw);
	return data === null ? null : { data, format: 'float32x2', transform: IDENTITY_UV };
};

/** @returns a `unorm16x2` set as dequantized `float32x2` */
const widenUvSet = (set: UvSet): UvSet => {
	const values = new Uint16Array(set.data);
	const out = new Float32Array(values.length);
	const [su, sv, ou, ov] = set.transform;
	for (let i = 0; i < values.length; i += 2) {
		out[i] = ou + (values[i] / 65_535) * su;
		out[i + 1] = ov + (values[i + 1] / 65_535) * sv;
	}
	return { data: out.buffer, format: 'float32x2', transform: IDENTITY_UV };
};

/**
 * decodes UV sets 0 and 1 into one vertex format, so a pipeline per format covers both: a 16-bit set paired
 * with a float one is widened
 */
const decodeUvs = (blob: GeometryBlob): DecodedUvs => {
	let sets = [decodeUvSet(blob, VertexAttribute.TexCoord0), decodeUvSet(blob, VertexAttribute.TexCoord0 + 1)];
	if (sets.some((set) => set?.format === 'float32x2')) {
		sets = sets.map((set) => (set?.format === 'unorm16x2' ? widenUvSet(set) : set));
	}
	const [uv0, uv1] = sets;
	return {
		uvs: [uv0?.data ?? null, uv1?.data ?? null],
		uvFormat: uv0?.format ?? uv1?.format ?? 'float32x2',
		// a mesh without UV set 1 draws it from set 0 (`ResidentGeometry.vertices`), with set 0's dequantization
		uvTransforms: [uv0?.transform ?? IDENTITY_UV, uv1?.transform ?? uv0?.transform ?? IDENTITY_UV],
	};
};

/** @returns a UV set as dequantized `float32x2`, or `null` for a format the viewer doesn't read */
const decodeFloatUvs = (
	blob: GeometryBlob,
	stream: GeometryStream,
	raw: Uint8Array<ArrayBuffer>,
): ArrayBuffer | null => {
	const vertexCount = blob.vertexCount;
	const out = new Float32Array(vertexCount * 2);
	switch (stream.format) {
		case GeometryVertexFormat.Float32x2: {
			out.set(new Float32Array(raw.buffer, raw.byteOffset, vertexCount * 2));
			break;
		}
		case GeometryVertexFormat.Snorm8x4: {
			const values = new Int8Array(raw.buffer);
			for (let v = 0; v < vertexCount; v++) {
				out[v * 2] = Math.max(-1, values[v * 4] / 127);
				out[v * 2 + 1] = Math.max(-1, values[v * 4 + 1] / 127);
			}
			break;
		}
		default: {
			return null;
		}
	}
	if ((stream.flags & GeometryStreamFlags.Dequantize) !== 0) {
		for (let v = 0; v < vertexCount; v++) {
			out[v * 2] = stream.offset[0] + out[v * 2] * stream.scale[0];
			out[v * 2 + 1] = stream.offset[1] + out[v * 2 + 1] * stream.scale[1];
		}
	}
	return out.buffer;
};

/**
 * decodes the vertex colours to `unorm8x4`, so every mesh shares one vertex format. the shaders that read
 * them want weights in [0, 1], so wider half-float colours are clamped
 */
const decodeColors = (blob: GeometryBlob): ArrayBuffer | null => {
	const stream = findStream(blob, VertexAttribute.Color);
	if (stream === undefined) {
		return null;
	}
	const raw = decodeVertices(blob, stream);
	switch (stream.format) {
		case GeometryVertexFormat.Unorm8x4: {
			return raw.buffer;
		}
		case GeometryVertexFormat.Float16x4: {
			const view = new DataView(raw.buffer);
			const out = new Uint8Array(raw.length / 2);
			for (let i = 0; i < out.length; i++) {
				out[i] = Math.round(Math.min(Math.max(view.getFloat16(i * 2, true), 0), 1) * 255);
			}
			return out.buffer;
		}
		default: {
			throw new Error(`geometry colours have format ${stream.format}, expected unorm8x4 or float16x4`);
		}
	}
};

const decodeGeometry = (
	id: number,
	raw: Uint8Array,
): { response: DecodedGeometry; transfer: Transferable[] } => {
	const blob = decodeGeometryBlob(raw);
	const position = findStream(blob, VertexAttribute.Position);
	let positionFormat: DecodedGeometry['positionFormat'];
	let positions: ArrayBuffer | null = null;
	if (position?.format === GeometryVertexFormat.Float32x4) {
		positionFormat = 'float32x4';
		positions = decodeAttribute(blob, VertexAttribute.Position, GeometryVertexFormat.Float32x4);
	} else {
		positionFormat = 'unorm16x4';
		positions = decodeAttribute(blob, VertexAttribute.Position, GeometryVertexFormat.Unorm16x4);
	}
	if (position === undefined || positions === null) {
		throw new Error('geometry has no positions');
	}
	const normals = decodeNormals(blob);
	const { uvs, uvFormat, uvTransforms } = decodeUvs(blob);
	const tangents = decodeAttribute(blob, VertexAttribute.Tangent, GeometryVertexFormat.Snorm8x4);
	const colors = decodeColors(blob);
	const indexSize = blob.flags & GeometryFlags.IndexU32 ? 4 : 2;
	// index buffers are bound whole and must be a multiple of 4 bytes
	const indices = new Uint8Array(Math.ceil((blob.indexCount * indexSize) / 4) * 4);
	MeshoptDecoder.decodeIndexBuffer(indices, blob.indexCount, indexSize, blob.indices);
	const skin =
		blob.animation === null
			? null
			: decodeSkin(blob, blob.animation, position, { positions, normals, tangents });
	const transfer: Transferable[] = [positions, indices.buffer];
	for (const extra of [normals, ...uvs, tangents, colors, skin?.source ?? null, skin?.matrices ?? null]) {
		if (extra !== null) {
			transfer.push(extra);
		}
	}
	return {
		response: {
			id,
			kind: 'geometry',
			vertexCount: blob.vertexCount,
			indexSize,
			indices: indices.buffer,
			// an animation's output is quantized to the box its frames lie in
			positionOffset: blob.animation?.offset ?? position.offset,
			positionScale: blob.animation?.scale ?? position.scale,
			positionFormat,
			positions,
			normals,
			uvs,
			uvFormat,
			uvTransforms,
			tangents,
			colors,
			submeshes: blob.submeshes.map(({ firstIndex, indexCount, baseVertex }) => ({
				firstIndex,
				indexCount,
				baseVertex,
			})),
			skin,
		},
		transfer,
	};
};

/** gathers the bind pose's streams, the weights and bones into the source an animation reads */
const decodeSkin = (
	blob: GeometryBlob,
	animation: SkinAnimation,
	position: GeometryStream,
	bind: { positions: ArrayBuffer; normals: ArrayBuffer | null; tangents: ArrayBuffer | null },
): DecodedSkin => {
	const weights = decodeAttribute(blob, VertexAttribute.BlendWeight, GeometryVertexFormat.Unorm16x4);
	const wideBones = findStream(blob, VertexAttribute.BlendIndices)?.format === GeometryVertexFormat.Uint16x4;
	const bones = decodeAttribute(
		blob,
		VertexAttribute.BlendIndices,
		wideBones ? GeometryVertexFormat.Uint16x4 : GeometryVertexFormat.Uint8x4,
	);
	if (weights === null || bones === null) {
		throw new Error('animated geometry has no bone weights or indices');
	}
	const parts = [bind.positions, bind.normals, bind.tangents, weights, bones];
	const words: number[] = [];
	let size = 0;
	for (const part of parts) {
		words.push(part === null ? -1 : size / 4);
		size += part?.byteLength ?? 0;
	}
	const source = new Uint8Array(size);
	for (const [i, part] of parts.entries()) {
		if (part !== null) {
			source.set(new Uint8Array(part), words[i] * 4);
		}
	}
	return {
		source: source.buffer,
		normalWord: words[1],
		tangentWord: words[2],
		weightWord: words[3],
		boneWord: words[4],
		wideBones,
		bindOffset: position.offset,
		bindScale: position.scale,
		boneCount: animation.boneCount,
		frameCount: animation.frameCount,
		frameRate: animation.frameRate,
		matrices: animation.matrices.slice().buffer,
	};
};

const expandPage = (raw: Uint8Array, side: number) => expandBlocks(raw, {
	format: 'bc3-rgba-unorm', width: side, height: side, depthOrArrayLayers: 1, levels: 1,
});

/**
 * The worker and OEM camera baker must resolve block palettes against the same scene chains.
 * @param request stored range and requested representation
 * @param data source buffer shared by one or more jobs
 * @param chainIndex the scene's chain palette lookup
 * @returns decoded payload and worker transfer list
 */
export const decodeData = async (
	request: DecodeRequest,
	data: ArrayBuffer,
	chainIndex?: ReadonlyMap<bigint, number>,
): Promise<{ response: DecodeResponse; transfer: Transferable[] }> => {
	await wasmReady;
	const step = unwrapSync(request, data);
	const unwrapped: Unwrapped =
		step.kind === 'ready'
			? step.unwrapped
			: { raw: await decodeAvifContainer(step.stored, request.rawLength), owned: true };
	const raw = unwrapped.raw;
	switch (request.kind) {
		case 'heights': {
			const { side, samples } = decodeHeightPage(raw);
			// pad to a whole number of 32-bit words for the storage buffer upload
			const padded = new Uint16Array(samples.length + (samples.length & 1));
			padded.set(samples);
			return {
				response: { id: request.id, kind: 'heights', side, samples: padded },
				transfer: [padded.buffer],
			};
		}
		case 'surface': {
			const page = decodeSurfacePage(raw);
			// copies, so each image is a buffer of its own for the upload
			const albedo = request.expand ? await expandPage(page.albedo, page.side) : page.albedo.slice().buffer;
			const normal = request.expand ? await expandPage(page.normal, page.side) : page.normal.slice().buffer;
			return {
				response: { id: request.id, kind: 'surface', side: page.side, albedo, normal },
				transfer: [albedo, normal],
			};
		}
		case 'splat': {
			const page = decodeSplatPage(raw);
			const control = page.control.slice().buffer;
			const tint = request.expand ? await expandPage(page.tint, page.side) : page.tint.slice().buffer;
			const index = splatIndex(page).buffer;
			return {
				response: {
					id: request.id,
					kind: 'splat',
					side: page.side,
					cells: page.cells,
					control,
					tint,
					index,
				},
				transfer: [control, tint, index],
			};
		}
		case 'layer':
		case 'texture':
		case 'irradiance': {
			if (request.kind === 'texture' && request.jump) {
				const { width, height, slices, levels, preserveAlphaCoverage } = request.jump;
				if (raw.byteLength !== width * height * slices * 4) {
					throw new Error('RGBA texture dimensions disagree with the decoded piece');
				}
				const data = generateRgbaMipChain(raw, width, height, slices, levels, preserveAlphaCoverage).buffer;
				return {
					response: { id: request.id, kind: 'texture', data, generatedLevels: levels },
					transfer: [data],
				};
			}
			if (request.kind !== 'irradiance' && request.expand) {
				const data = await expandBlocks(raw, request.expand);
				return { response: { id: request.id, kind: request.kind, data }, transfer: [data] };
			}
			// stored as the GPU reads them
			// copied where other requests read the same buffer
			const data = unwrapped.owned ? ownBuffer(raw) : raw.slice().buffer;
			return { response: { id: request.id, kind: request.kind, data }, transfer: [data] };
		}
		case 'instances': {
			let built: ReturnType<typeof buildInstanceRows>;
			let rowFlags: Uint8Array | undefined;
			if (request.foliage) {
				const expanded = buildFoliageRows(decodeFoliageBlock(raw, chainIndex), request.perPlant);
				built = expanded.built;
				rowFlags = expanded.rowFlags;
			} else {
				const block = decodeInstanceBlock(raw, chainIndex);
				built = buildInstanceRows(block, request.rowKinds ?? []);
				rowFlags = block.rowFlags;
			}
			const bounds = buildRowBounds(
				{
					rowsF32: new Float32Array(built.rows.buffer),
					cull: built.cull,
					runs: built.runs,
					spins: built.spins,
					rides: built.rides,
				},
				rowFlags,
			);
			const transfer: Transferable[] = [
				bounds.groups.buffer,
				bounds.mirrored.buffer,
				bounds.segments.buffer,
				bounds.groupSegments.buffer,
				built.rows.buffer,
				built.cull.buffer,
				built.runs.buffer,
				built.placements.buffer,
			];
			if (built.spins !== null) {
				transfer.push(
					built.spins.rows.buffer,
					built.spins.values.buffer,
					built.spins.base.buffer,
					built.spins.runs.buffer,
				);
			}
			if (built.floaters !== null) {
				transfer.push(built.floaters.rows.buffer, built.floaters.volumes.buffer);
			}
			if (built.cloths !== null) {
				transfer.push(built.cloths.rows.buffer, built.cloths.values.buffer);
			}
			if (built.motions != null) {
				transfer.push(
					built.motions.rows.buffer,
					built.motions.values.buffer,
					built.motions.base.buffer,
					built.motions.runs.buffer,
				);
			}
			if (built.foliageClusters != null) {
				transfer.push(built.foliageClusters.buffer);
			}
			if (built.rides !== null) {
				transfer.push(
					built.rides.rows.buffer,
					built.rides.pathOf.buffer,
					built.rides.base.buffer,
					built.rides.runs.buffer,
					...built.rides.paths.map((path) => path.offsets.buffer),
				);
			}
			return {
				response: { id: request.id, kind: 'instances', ...built, bounds },
				transfer,
			};
		}
		case 'geometry': {
			return decodeGeometry(request.id, raw);
		}
		case 'animation': {
			const clip = decodeAnimationBlob(raw);
			const transfer: Transferable[] = [];
			switch (clip.kind) {
				case AnimationKind.Skin: {
					const copy = new Float32Array(clip.matrices);
					clip.matrices = copy;
					transfer.push(copy.buffer);
					break;
				}
				case AnimationKind.Transform: {
					const copy = new Float32Array(clip.frames);
					clip.frames = copy;
					transfer.push(copy.buffer);
					break;
				}
				case AnimationKind.Material: {
					for (const track of clip.tracks) {
						const copy = new Float32Array(track.samples);
						track.samples = copy;
						transfer.push(copy.buffer);
					}
					break;
				}
				default: {
					break;
				}
			}
			return { response: { id: request.id, kind: 'animation', clip }, transfer };
		}
	}
};
