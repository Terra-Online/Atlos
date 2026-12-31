/**
 * offline visually-lossless web package optimizer: transcodes BC7/BC5 textures and terrain splat layers to
 * {@link BlobCodec.Avif} (`rgba8unorm` / `rgba8unorm-srgb`, with split grayscale channels for linear maps and
 * worker-generated mip tails), quantizes `float32x4` geometry positions to `unorm16x4` with subtle bottom-bit
 * cleanup + Zstd 19, trims unused trailing water normal layers, and writes Brotli-11 `core.czar.br`.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, constants, crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import {
	AvifChannelKind,
	type AvifChannelPayload,
	type AvifHdrLevelPayload,
	AvifTextureFlags,
	AvifTextureMode,
	encodeAvifTexture,
	generateRgbaMipChain,
	rgbaMipChainBytes,
} from '@endfield/noclip-format/avif-texture';
import { type BlobRecord, decodeBlobTable, encodeBlobTable } from '@endfield/noclip-format/blob-table';
import { BlobCodec, BlobKind } from '@endfield/noclip-format/blobs';
import {
	GeometryStreamFlags,
	GeometryVertexFormat,
	VertexAttribute,
	decodeGeometryBlob,
	encodeGeometryBlob,
} from '@endfield/noclip-format/geometry';
import {
	ARCHIVE_ID_LENGTH,
	type ArchiveInfo,
	CORE_ARCHIVE,
	CORE_BROTLI,
	CORE_PATHS,
	type PackageManifest,
	archiveName,
} from '@endfield/noclip-format/manifest';
import { decodeTextureTable, encodeTextureTable } from '@endfield/noclip-format/texture-table';
import { type TextureEntry, textureLevelLayout } from '@endfield/noclip-format/textures';
import { TOUR_DIR } from '@endfield/noclip-format/tour';

import { planArchive } from '@mary-ext/czar';
import { decodeImage } from 'dds-ktx-parser';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

import { decodeBc6hUf16Slice } from './bc6h.ts';

/** options for {@link optimizePackage} */
export interface OptimizePackageOptions {
	/** source packed package directory */
	sourceDir: string;
	/** destination optimized package directory (must differ from `sourceDir`) */
	targetDir: string;
	/** AVIF quality (0–100) for sRGB colour textures */
	srgbQuality: number;
	/** AVIF quality (0–100) for linear per-channel textures (normals/ORM/water) */
	linearQuality: number;
	/** AVIF encoder speed (0 slow/smallest – 10 fastest) */
	speed: number;
	/** number of parallel Python AVIF worker processes */
	workers: number;
}

interface CzarHeader {
	files: { path: string; offset: number; size: number; crc32: number }[];
}

const readCzarHeader = async (filePath: string): Promise<{ header: CzarHeader; dataOffset: number }> => {
	await using fh = await open(filePath, 'r');
	const prelude = Buffer.alloc(16);
	await fh.read(prelude, 0, 16, 0);
	const hdrLen = prelude.readUInt32LE(8);
	const hdrBuf = Buffer.alloc(hdrLen);
	await fh.read(hdrBuf, 0, hdrLen, 16);
	const dataOffset = Math.ceil((16 + hdrLen) / 16) * 16;
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted czar archive header
	return { header: JSON.parse(hdrBuf.toString('utf8')) as CzarHeader, dataOffset };
};

interface AvifWorkerJob {
	/** 0 = sRGB RGBA, 1 = Linear SplitChannels, 2 = HDR Log-RGB (3 B/px) */
	jobKind: 0 | 1 | 2;
	q0: number;
	q1: number;
	q2: number;
	q3: number;
	speed: number;
	width: number;
	totalHeight: number;
	pixels: Uint8Array;
}

export class AvifWorkerPool {
	#failure: Error | null = null;
	readonly #procs: {
		proc: ReturnType<typeof spawn>;
		busy: boolean;
		buf: Buffer;
		waiter: { resolve: (b: Buffer) => void; reject: (e: Error) => void } | null;
	}[] = [];
	readonly #queue: { job: AvifWorkerJob; resolve: (b: Buffer) => void; reject: (e: Error) => void }[] = [];

	constructor(count: number) {
		const workerScript = resolvePath(import.meta.dirname, 'avif-worker.py');
		for (let i = 0; i < count; i++) {
			const proc = spawn(process.platform === 'win32' ? 'python' : 'python3', [workerScript], {
				stdio: ['pipe', 'pipe', 'inherit'],
			});
			const slot = {
				proc,
				busy: false,
				buf: Buffer.alloc(0),
				waiter: null as { resolve: (b: Buffer) => void; reject: (e: Error) => void } | null,
			};
			proc.stdout?.on('data', (chunk: Buffer) => {
				slot.buf = Buffer.concat([slot.buf, chunk]);
				if (slot.waiter !== null && slot.buf.length >= 4) {
					const len = slot.buf.readUInt32LE(0);
					if (slot.buf.length >= 4 + len) {
						const payload = Buffer.from(slot.buf.subarray(4, 4 + len));
						slot.buf = slot.buf.subarray(4 + len);
						const w = slot.waiter;
						slot.waiter = null;
						slot.busy = false;
						w.resolve(payload);
						this.#pump();
					}
				}
			});
			proc.once('error', (error) => this.#fail(error));
			proc.stdin?.once('error', (error) => this.#fail(error));
			proc.once('exit', (code) => this.#fail(new Error(`avif-worker exited with code ${String(code)}`)));
			this.#procs.push(slot);
		}
	}

	encode(job: AvifWorkerJob): Promise<Buffer> {
		if (this.#failure) return Promise.reject(this.#failure);
		return new Promise((resolve, reject) => {
			this.#queue.push({ job, resolve, reject });
			this.#pump();
		});
	}

	#fail(error: Error): void {
		if (this.#failure) return;
		this.#failure = error;
		for (const slot of this.#procs) slot.waiter?.reject(error);
		for (const job of this.#queue.splice(0)) job.reject(error);
		this.close();
	}

	#pump(): void {
		for (const slot of this.#procs) {
			if (slot.busy || this.#queue.length === 0) {
				continue;
			}
			const next = this.#queue.shift()!;
			slot.busy = true;
			slot.waiter = { resolve: next.resolve, reject: next.reject };
			const hdr = Buffer.allocUnsafe(10);
			hdr.writeUInt8(next.job.jobKind, 0);
			hdr.writeUInt8(next.job.q0, 1);
			hdr.writeUInt8(next.job.q1, 2);
			hdr.writeUInt8(next.job.q2, 3);
			hdr.writeUInt8(next.job.q3, 4);
			hdr.writeUInt8(next.job.speed, 5);
			hdr.writeUInt16LE(next.job.width, 6);
			hdr.writeUInt16LE(next.job.totalHeight, 8);
			slot.proc.stdin?.write(hdr);
			slot.proc.stdin?.write(next.job.pixels);
		}
	}

	close(): void {
		for (const slot of this.#procs) {
			slot.proc.stdin?.end();
			slot.proc.kill();
		}
	}
}

/** Encode one contiguous run of authored BC6H cube levels. Faces are kept in WebGPU order. */
export const encodeProbe = async (
	raw: Uint8Array,
	shape: { width: number; height: number; slices: number; levelCount: number },
	pool: Pick<AvifWorkerPool, 'encode'>,
	quality: number,
	speed: number,
): Promise<Uint8Array> => {
	const { width, height, slices, levelCount } = shape;
	if (
		width !== height ||
		slices !== 6 ||
		width < 1 ||
		levelCount < 1 ||
		levelCount > Math.floor(Math.log2(width)) + 1 ||
		height * slices > 65535
	) {
		throw new Error('invalid BC6H cube dimensions');
	}
	const levels: AvifHdrLevelPayload[] = [];
	let offset = 0;
	for (let level = 0; level < levelCount; level++) {
		const side = Math.max(1, width >> level);
		const faceBytes = Math.ceil(side / 4) ** 2 * 16;
		if (offset + faceBytes * slices > raw.length) throw new Error('truncated BC6H cube');
		const decode = (face: number) => {
			const start = offset + face * faceBytes;
			return decodeBc6hUf16Slice(raw.subarray(start, start + faceBytes), side, side);
		};
		// A 2K cube would retain 384 MiB of float data. Decode its faces
		// again after finding the common exposure rather than caching all six.
		const cached: Float32Array[] = [];
		let peak = 0;
		for (let face = 0; face < slices; face++) {
			const pixels = decode(face);
			if (side <= 512) cached.push(pixels);
			for (let i = 0; i < pixels.length; i += 4) {
				peak = Math.max(peak, pixels[i], pixels[i + 1], pixels[i + 2]);
			}
		}
		const maxLog = Math.max(1e-4, Math.log2(1 + peak));
		const rgb = new Uint8Array(side * side * slices * 3);
		let at = 0;
		for (let face = 0; face < slices; face++) {
			const pixels = cached[face] ?? decode(face);
			for (let i = 0; i < pixels.length; i += 4) {
				for (let c = 0; c < 3; c++) {
					rgb[at++] = Math.round((Math.log2(1 + pixels[i + c]) / maxLog) * 255);
				}
			}
		}
		offset += faceBytes * slices;
		if (side < 8) {
			levels.push({ maxLog, kind: 0, data: rgb });
		} else {
			// oxlint-disable-next-line no-await-in-loop -- keep one image at a time in the encoder
			const data = await pool.encode({
				jobKind: 2,
				q0: quality,
				q1: 0,
				q2: 0,
				q3: 0,
				speed,
				width: side,
				totalHeight: side * slices,
				pixels: rgb,
			});
			levels.push({ maxLog, kind: 1, data });
		}
	}
	if (offset !== raw.length) throw new Error('trailing BC6H cube bytes');
	return encodeAvifTexture({
		mode: AvifTextureMode.HdrLogRgb,
		flags: 0,
		width,
		height,
		slices,
		levelCount,
		levels,
	});
};

const wrapWorkerPayload = (
	payload: Buffer,
	meta: { width: number; height: number; slices: number; levelCount: number },
): Uint8Array => {
	const mode = payload.readUInt8(0);
	const opaque = payload.readUInt8(1);
	const flags =
		(meta.levelCount > 1 ? AvifTextureFlags.GenerateMips : 0) | (opaque ? AvifTextureFlags.OpaqueAlpha : 0);
	if (mode === 0) {
		const len = payload.readUInt32LE(2);
		return encodeAvifTexture({
			mode: AvifTextureMode.Rgba,
			flags,
			levelCount: meta.levelCount,
			slices: meta.slices,
			width: meta.width,
			height: meta.height,
			levels: [payload.subarray(6, 6 + len)],
		});
	}
	if (mode === 2) {
		const rgbLen = payload.readUInt32LE(2);
		const rgb = payload.subarray(6, 6 + rgbLen);
		const aLen = payload.readUInt32LE(6 + rgbLen);
		const alpha = payload.subarray(10 + rgbLen, 10 + rgbLen + aLen);
		return encodeAvifTexture({
			mode: AvifTextureMode.RgbPlusAlpha,
			flags,
			levelCount: meta.levelCount,
			slices: meta.slices,
			width: meta.width,
			height: meta.height,
			levels: [[rgb, alpha]],
		});
	}
	const channels: AvifChannelPayload[] = [];
	let at = 2;
	for (let c = 0; c < 4; c++) {
		const kind = payload.readUInt8(at++);
		if (kind === 0) {
			channels.push({ kind: AvifChannelKind.Constant, value: payload.readUInt8(at++) });
		} else {
			const len = payload.readUInt32LE(at);
			at += 4;
			channels.push({ kind: AvifChannelKind.Avif, data: payload.subarray(at, at + len) });
			at += len;
		}
	}
	return encodeAvifTexture({
		mode: AvifTextureMode.SplitChannels,
		flags,
		levelCount: meta.levelCount,
		slices: meta.slices,
		width: meta.width,
		height: meta.height,
		levels: [[channels[0], channels[1], channels[2], channels[3]]],
	});
};

const ddsFormatOf = (fmt: string): 'BC7' | 'BC5' | 'BC6H' | null => {
	if (fmt === 'bc7-rgba-unorm' || fmt === 'bc7-rgba-unorm-srgb') {
		return 'BC7';
	}
	if (fmt === 'bc5-rg-unorm') {
		return 'BC5';
	}
	if (fmt === 'bc6h-rgb-ufloat') {
		return 'BC6H';
	}
	return null;
};

const targetFormatOf = (fmt: string): 'rgba8unorm-srgb' | 'rgba8unorm' | 'rgb9e5ufloat' | null => {
	if (fmt === 'bc7-rgba-unorm-srgb') {
		return 'rgba8unorm-srgb';
	}
	if (fmt === 'bc7-rgba-unorm' || fmt === 'bc5-rg-unorm') {
		return 'rgba8unorm';
	}
	if (fmt === 'bc6h-rgb-ufloat') {
		return 'rgb9e5ufloat';
	}
	return null;
};

const decodeTopLevelRgba = (
	bcBytes: Uint8Array,
	ddsFmt: 'BC7' | 'BC5',
	width: number,
	height: number,
	slices: number,
): Uint8Array => {
	const rowPitch = Math.ceil(width / 4) * 16;
	const sliceBcBytes = rowPitch * Math.ceil(height / 4);
	const out = new Uint8Array(width * height * slices * 4);
	for (let s = 0; s < slices; s++) {
		const dec = decodeImage(
			bcBytes.subarray(s * sliceBcBytes, (s + 1) * sliceBcBytes),
			ddsFmt,
			{
				offset: 0,
				length: sliceBcBytes,
				level: 0,
				face: 0,
				arrayIndex: 0,
				depth: 1,
				rowPitch,
				shape: { width, height },
			},
			0,
		);
		if (ddsFmt === 'BC5') {
			// ensure B=0, A=255 matching WebGPU BC5 sampling semantics
			for (let i = 0; i < dec.length; i += 4) {
				dec[i + 2] = 0;
				dec[i + 3] = 255;
			}
		}
		out.set(dec, s * width * height * 4);
	}
	return out;
};

const optimizeGeometryRaw = (raw: Uint8Array): Uint8Array | null => {
	const g = decodeGeometryBlob(raw);
	const vc = g.vertexCount;
	const isAnimated = g.animation !== null;
	let changed = false;

	const newStreams: typeof g.streams = [];
	for (const stream of g.streams) {
		// viewer only reads TexCoord0 (4) and TexCoord1 (5); TexCoord2..7 (6..11) are unread
		if (stream.attribute >= 6 && stream.attribute <= 11) {
			changed = true;
			continue;
		}
		const stride = [8, 4, 4, 4, 8, 4, 8, 16, 4, 8][stream.format];
		const vbuf = new Uint8Array(vc * stride);
		MeshoptDecoder.decodeVertexBuffer(vbuf, vc, stride, stream.data);

		if (stream.attribute === VertexAttribute.Position && !isAnimated) {
			if (stream.format === GeometryVertexFormat.Float32x4) {
				const f32 = new Float32Array(vbuf.buffer, vbuf.byteOffset, vc * 4);
				let minX = Infinity;
				let minY = Infinity;
				let minZ = Infinity;
				let maxX = -Infinity;
				let maxY = -Infinity;
				let maxZ = -Infinity;
				let wOk = true;
				for (let i = 0; i < vc; i++) {
					const x = f32[i * 4];
					const y = f32[i * 4 + 1];
					const z = f32[i * 4 + 2];
					const w = f32[i * 4 + 3];
					if (
						!Number.isFinite(x) ||
						!Number.isFinite(y) ||
						!Number.isFinite(z) ||
						!Number.isFinite(w) ||
						w < -1e-4 ||
						w > 1.0001
					) {
						wOk = false;
						break;
					}
					if (x < minX) {
						minX = x;
					}
					if (x > maxX) {
						maxX = x;
					}
					if (y < minY) {
						minY = y;
					}
					if (y > maxY) {
						maxY = y;
					}
					if (z < minZ) {
						minZ = z;
					}
					if (z > maxZ) {
						maxZ = z;
					}
				}
				if (wOk && Number.isFinite(minX)) {
					const sx = maxX - minX;
					const sy = maxY - minY;
					const sz = maxZ - minZ;
					const maxSpan = Math.max(sx, sy, sz);
					// adaptive <= 2 mm accuracy clamped to 11..14 bits
					const bits = Math.max(11, Math.min(14, Math.ceil(Math.log2(Math.max(1, maxSpan / 0.002)))));
					const shift = 16 - bits;
					const maxQ = (1 << bits) - 1;
					const out = new Uint8Array(vc * 8);
					const u16 = new Uint16Array(out.buffer);
					for (let i = 0; i < vc; i++) {
						const qx = sx > 0 ? Math.round(((f32[i * 4] - minX) / sx) * maxQ) << shift : 0;
						const qy = sy > 0 ? Math.round(((f32[i * 4 + 1] - minY) / sy) * maxQ) << shift : 0;
						const qz = sz > 0 ? Math.round(((f32[i * 4 + 2] - minZ) / sz) * maxQ) << shift : 0;
						const qw = Math.round(Math.max(0, Math.min(1, f32[i * 4 + 3])) * 65_535);
						u16[i * 4] = Math.min(65_535, qx);
						u16[i * 4 + 1] = Math.min(65_535, qy);
						u16[i * 4 + 2] = Math.min(65_535, qz);
						u16[i * 4 + 3] = qw;
					}
					changed = true;
					newStreams.push({
						...stream,
						format: GeometryVertexFormat.Unorm16x4,
						flags: stream.flags | GeometryStreamFlags.Dequantize,
						offset: [minX, minY, minZ] as [number, number, number],
						scale: [sx, sy, sz] as [number, number, number],
						data: MeshoptEncoder.encodeVertexBuffer(out, vc, 8),
					});
					continue;
				}
			} else if (
				stream.format === GeometryVertexFormat.Unorm16x4 &&
				(stream.flags & GeometryStreamFlags.Dequantize) !== 0
			) {
				const maxSpan = Math.max(stream.scale[0], stream.scale[1], stream.scale[2]);
				const bits = Math.max(11, Math.min(14, Math.ceil(Math.log2(Math.max(1, maxSpan / 0.002)))));
				const step = 1 << (16 - bits);
				const u16 = new Uint16Array(vbuf.buffer, vbuf.byteOffset, vc * 4);
				for (let i = 0; i < vc; i++) {
					u16[i * 4] = Math.min(65_535, Math.round(u16[i * 4] / step) * step);
					u16[i * 4 + 1] = Math.min(65_535, Math.round(u16[i * 4 + 1] / step) * step);
					u16[i * 4 + 2] = Math.min(65_535, Math.round(u16[i * 4 + 2] / step) * step);
				}
				changed = true;
				newStreams.push({ ...stream, data: MeshoptEncoder.encodeVertexBuffer(vbuf, vc, 8) });
				continue;
			}
		}

		if (
			stream.attribute === VertexAttribute.Normal &&
			stream.format === GeometryVertexFormat.Snorm16x2 &&
			(stream.flags & GeometryStreamFlags.Dequantize) === 0
		) {
			const i16 = new Int16Array(vbuf.buffer, vbuf.byteOffset, vc * 2);
			for (let i = 0; i < i16.length; i++) {
				// 8-bit octahedral quantization (~0.35° max error; zeroes entire low byte for Zstd)
				i16[i] = Math.max(-32_767, Math.min(32_767, Math.round(i16[i] / 256) * 256));
			}
			changed = true;
			newStreams.push({ ...stream, data: MeshoptEncoder.encodeVertexBuffer(vbuf, vc, 4) });
			continue;
		}

		if (stream.attribute === VertexAttribute.Tangent && stream.format === GeometryVertexFormat.Snorm8x4) {
			const i8 = new Int8Array(vbuf.buffer, vbuf.byteOffset, vc * 4);
			for (let i = 0; i < vc; i++) {
				i8[i * 4] = Math.max(-127, Math.min(127, Math.round(i8[i * 4] / 4) * 4));
				i8[i * 4 + 1] = Math.max(-127, Math.min(127, Math.round(i8[i * 4 + 1] / 4) * 4));
			}
			changed = true;
			newStreams.push({ ...stream, data: MeshoptEncoder.encodeVertexBuffer(vbuf, vc, 4) });
			continue;
		}

		if (stream.attribute === VertexAttribute.TexCoord0 || stream.attribute === VertexAttribute.TexCoord0 + 1) {
			if (stream.format === GeometryVertexFormat.Unorm16x2) {
				const u16 = new Uint16Array(vbuf.buffer, vbuf.byteOffset, vc * 2);
				for (let i = 0; i < u16.length; i++) {
					// 11-bit UV quantization (< 0.25 texel on 512 / < 0.5 texel on 1K)
					u16[i] = Math.min(65_535, Math.round(u16[i] / 32) * 32);
				}
				changed = true;
				newStreams.push({ ...stream, data: MeshoptEncoder.encodeVertexBuffer(vbuf, vc, 4) });
				continue;
			}
			if (stream.format === GeometryVertexFormat.Float32x2) {
				const f32 = new Float32Array(vbuf.buffer, vbuf.byteOffset, vc * 2);
				let minU = Infinity;
				let minV = Infinity;
				let maxU = -Infinity;
				let maxV = -Infinity;
				let ok = true;
				for (let i = 0; i < vc; i++) {
					const u = f32[i * 2];
					const v = f32[i * 2 + 1];
					if (!Number.isFinite(u) || !Number.isFinite(v)) {
						ok = false;
						break;
					}
					if (u < minU) {
						minU = u;
					}
					if (u > maxU) {
						maxU = u;
					}
					if (v < minV) {
						minV = v;
					}
					if (v > maxV) {
						maxV = v;
					}
				}
				if (ok && Number.isFinite(minU)) {
					const su = maxU - minU;
					const sv = maxV - minV;
					const out = new Uint8Array(vc * 4);
					const u16 = new Uint16Array(out.buffer);
					for (let i = 0; i < vc; i++) {
						u16[i * 2] = su > 0 ? Math.min(65_535, Math.round(((f32[i * 2] - minU) / su) * 2047) << 5) : 0;
						u16[i * 2 + 1] = sv > 0 ? Math.min(65_535, Math.round(((f32[i * 2 + 1] - minV) / sv) * 2047) << 5) : 0;
					}
					changed = true;
					newStreams.push({
						...stream,
						format: GeometryVertexFormat.Unorm16x2,
						flags: stream.flags | GeometryStreamFlags.Dequantize,
						offset: [minU, minV, 0] as [number, number, number],
						scale: [su, sv, 0] as [number, number, number],
						data: MeshoptEncoder.encodeVertexBuffer(out, vc, 4),
					});
					continue;
				}
			}
		}

		newStreams.push(stream);
	}

	if (!changed) {
		return null;
	}
	return encodeGeometryBlob({ ...g, streams: newStreams });
};

const writeArchiveFromBlobs = async (
	outPath: string,
	entries: { path: string; bytes: Uint8Array }[],
): Promise<{ size: number; dataOffset: number; id: string }> => {
	const sources = entries.map((e, i) => ({
		path: e.path,
		size: e.bytes.byteLength,
		crc32: crc32(e.bytes),
		index: i,
	}));
	const plan = planArchive(sources);
	const id = createHash('sha256').update(plan.head).digest('hex').slice(0, ARCHIVE_ID_LENGTH);
	await mkdir(dirname(outPath), { recursive: true });
	await using fh = await open(outPath, 'w');
	await fh.write(plan.head, 0, plan.head.length, 0);
	let pos = plan.head.length;
	for (const seg of plan.segments) {
		if (seg.position > pos) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- sequential archive padding
			await fh.write(Buffer.alloc(seg.position - pos), 0, seg.position - pos, pos);
			pos = seg.position;
		}
		const bytes = entries[seg.source.index].bytes;
		// oxlint-disable-next-line eslint/no-await-in-loop -- sequential archive segment write
		await fh.write(bytes, 0, bytes.byteLength, pos);
		pos += bytes.byteLength;
	}
	if (plan.size > pos) {
		await fh.write(Buffer.alloc(plan.size - pos), 0, plan.size - pos, pos);
	}
	return { size: plan.size, dataOffset: plan.head.length, id };
};

/**
 * creates a visually-lossless web-optimized copy of an existing packed package.
 *
 * @param options source/target directories and encoding quality parameters
 */
export const optimizePackage = async (options: OptimizePackageOptions): Promise<void> => {
	await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
	const src = resolvePath(options.sourceDir);
	const dst = resolvePath(options.targetDir);
	if (src === dst) {
		throw new Error('targetDir must differ from sourceDir');
	}
	await mkdir(dst, { recursive: true });

	const corePath = join(src, CORE_ARCHIVE);
	const coreRaw = await readFile(corePath);
	const { header: coreHdr, dataOffset: coreDataOffset } = await readCzarHeader(corePath);
	const coreFiles = new Map<string, Uint8Array>();
	for (const f of coreHdr.files) {
		coreFiles.set(f.path, coreRaw.subarray(coreDataOffset + f.offset, coreDataOffset + f.offset + f.size));
	}

	const getCoreZst = (p: string): Uint8Array => zstdDecompressSync(coreFiles.get(p)!);
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted package manifest
	const manifest = JSON.parse(Buffer.from(getCoreZst(CORE_PATHS.manifest)).toString('utf8')) as PackageManifest;
	const blobs = decodeBlobTable(coreFiles.get(CORE_PATHS.blobs)!);
	const texTable = decodeTextureTable(getCoreZst(CORE_PATHS.textures));

	// Check water wave normal array unused trailing layer trim
	let waterNormalTexId = -1;
	let waterTrimLayers = 0;
	if (coreFiles.has(CORE_PATHS.water)) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted water table
		const water = JSON.parse(Buffer.from(getCoreZst(CORE_PATHS.water)).toString('utf8')) as {
			global?: { normalMaps?: number | null };
			configs?: { normalMapIndex?: number }[];
		};
		const nmId = water.global?.normalMaps ?? null;
		if (typeof nmId === 'number') {
			const entry = texTable.entry(nmId);
			if (entry?.status === 'ready' && entry.kind === '2d-array' && entry.depthOrArrayLayers > 1) {
				let maxLayer = 0;
				for (const cfg of water.configs ?? []) {
					if (typeof cfg.normalMapIndex === 'number' && cfg.normalMapIndex > maxLayer) {
						maxLayer = cfg.normalMapIndex;
					}
				}
				if (maxLayer + 1 < entry.depthOrArrayLayers) {
					waterNormalTexId = nmId;
					waterTrimLayers = maxLayer + 1;
				}
			}
		}
	}

	// Determine transcode-eligible textures whose piece blobs are not shared with incompatible formats
	// Analyze how every texture ID is used across materials, environment, water, and particles
	// so provably unused alpha channels can be dropped and normal/ORM/sky textures get role-tuned quality.
	const texRoles = new Map<number, Set<string>>();
	const addRole = (id: unknown, role: string): void => {
		if (typeof id !== 'number' || id < 0) {
			return;
		}
		let set = texRoles.get(id);
		if (set === undefined) {
			set = new Set();
			texRoles.set(id, set);
		}
		set.add(role);
	};
	if (coreFiles.has(CORE_PATHS.materials)) {
		interface MaterialSlotRef {
			texture?: number;
		}
		interface MaterialSurfaceJson {
			kind?: string;
			alphaClip?: unknown;
			blend?: string;
			metallicFromBaseAlpha?: boolean;
			foliage?: unknown;
			textures?: {
				base?: MaterialSlotRef | null;
				normal?: MaterialSlotRef | null;
				mro?: MaterialSlotRef | null;
				emissive?: MaterialSlotRef | null;
			};
			triChannel?: { mask?: MaterialSlotRef | null } | null;
			detail?: { texture?: MaterialSlotRef | null } | null;
			overlay?: { base?: MaterialSlotRef | null; bump?: MaterialSlotRef | null } | null;
		}
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted material table
		const mats = JSON.parse(Buffer.from(getCoreZst(CORE_PATHS.materials)).toString('utf8')) as {
			entries: { status: string; surface?: MaterialSurfaceJson }[];
		};
		for (const m of mats.entries) {
			if (m.status !== 'ready' || m.surface === undefined) {
				continue;
			}
			const sf = m.surface;
			if (sf.kind === 'lit') {
				const needsBaseAlpha =
					sf.alphaClip !== null ||
					sf.blend !== 'opaque' ||
					Boolean(sf.metallicFromBaseAlpha) ||
					sf.foliage !== null ||
					sf.overlay !== null;
				addRole(sf.textures?.base?.texture, needsBaseAlpha ? 'lit.base.alpha' : 'lit.base.opaque');
				addRole(sf.textures?.normal?.texture, 'lit.normal');
				addRole(sf.textures?.mro?.texture, 'lit.mro');
				addRole(sf.textures?.emissive?.texture, 'lit.emissive');
				addRole(sf.triChannel?.mask?.texture, 'lit.triMask');
				addRole(sf.detail?.texture?.texture, 'lit.detail');
				addRole(sf.overlay?.base?.texture, 'lit.overlay');
				addRole(sf.overlay?.bump?.texture, 'lit.overlay');
			} else {
				for (const match of JSON.stringify(sf).matchAll(/"texture":(\d+)/g)) {
					addRole(Number(match[1]), 'surface.other');
				}
			}
		}
	}
	for (const p of [CORE_PATHS.environment, CORE_PATHS.water, CORE_PATHS.particles]) {
		if (!coreFiles.has(p)) {
			continue;
		}
		const txt = Buffer.from(getCoreZst(p)).toString('utf8');
		for (const match of txt.matchAll(
			/"(?:texture|cloud|sky|star|planet|moon|sun|noise|lut|flowNoise|flowMap|causticMap|normalMaps|rainMap)[A-Za-z0-9]*":(\d+)/gi,
		)) {
			addRole(Number(match[1]), 'global');
		}
	}

	const canDropSrgbAlpha = (texId: number): boolean => {
		const roles = texRoles.get(texId);
		return roles !== undefined && roles.size > 0 && [...roles].every((r) => r === 'lit.base.opaque');
	};
	const canDropLinearAlpha = (texId: number): boolean => {
		const roles = texRoles.get(texId);
		return (
			roles !== undefined &&
			roles.size > 0 &&
			[...roles].every((r) => r === 'lit.triMask' || r === 'lit.mro')
		);
	};
	const isNormalRole = (texId: number): boolean => {
		const roles = texRoles.get(texId);
		return roles !== undefined && roles.has('lit.normal');
	};

	const texEntries: TextureEntry[] = [];
	const blobTexUsers = new Map<number, number[]>();
	for (let i = 0; i < texTable.count; i++) {
		const e = texTable.entry(i)!;
		texEntries.push(e);
		if (e.status === 'ready') {
			for (const p of e.pieces) {
				const list = blobTexUsers.get(p.blob) ?? [];
				list.push(i);
				blobTexUsers.set(p.blob, list);
			}
		}
	}

	const eligibleTex = new Set<number>();
	for (let i = 0; i < texEntries.length; i++) {
		const e = texEntries[i];
		if (
			e.status !== 'ready' ||
			(e.kind !== '2d' && e.kind !== '2d-array' && e.kind !== 'cube') ||
			ddsFormatOf(e.format) === null ||
			(e.format === 'bc6h-rgb-ufloat' && e.kind !== 'cube')
		) {
			continue;
		}
		const targetFmt = targetFormatOf(e.format);
		let ok = true;
		for (const p of e.pieces) {
			for (const otherId of blobTexUsers.get(p.blob) ?? []) {
				const o = texEntries[otherId];
				if (
					o.status !== 'ready' ||
					(o.kind !== '2d' && o.kind !== '2d-array' && o.kind !== 'cube') ||
					targetFormatOf(o.format) !== targetFmt
				) {
					ok = false;
					break;
				}
			}
			if (!ok) {
				break;
			}
		}
		if (ok) {
			eligibleTex.add(i);
		}
	}

	// Collect per-blob texture transcode descriptors
	interface TexPieceJob {
		blobId: number;
		ddsFmt: 'BC7' | 'BC5' | 'BC6H';
		isSrgb: boolean;
		width: number;
		height: number;
		slices: number;
		srcSlices: number;
		levelCount: number;
		firstLevel: number;
		texWidth: number;
		texHeight: number;
		dropAlpha: boolean;
		dropLinearAlpha: boolean;
		isNormal: boolean;
	}
	const texBlobJobs = new Map<number, TexPieceJob>();
	for (const id of eligibleTex) {
		const e = texEntries[id];
		if (e.status !== 'ready') {
			continue;
		}
		const ddsFmt = ddsFormatOf(e.format)!;
		const isSrgb = e.format.includes('srgb');
		const dstSlices = id === waterNormalTexId ? waterTrimLayers : e.depthOrArrayLayers;
		for (const p of e.pieces) {
			if (texBlobJobs.has(p.blob)) {
				continue;
			}
			const users = blobTexUsers.get(p.blob) ?? [id];
			const layout = textureLevelLayout(e, p.firstLevel);
			texBlobJobs.set(p.blob, {
				blobId: p.blob,
				ddsFmt,
				isSrgb,
				width: layout.width,
				height: layout.height,
				slices: dstSlices,
				srcSlices: layout.depthOrArrayLayers,
				levelCount: p.levelCount,
				firstLevel: p.firstLevel,
				texWidth: e.width,
				texHeight: e.height,
				dropAlpha: users.every(canDropSrgbAlpha),
				dropLinearAlpha: users.every(canDropLinearAlpha),
				isNormal: users.some(isNormalRole),
			});
		}
		texEntries[id] = {
			...e,
			format: targetFormatOf(e.format)!,
			depthOrArrayLayers: dstSlices,
		};
	}

	// Terrain splat layer jobs
	const splat = manifest.terrain?.splat ?? null;
	if (splat !== null) {
		for (const blobId of splat.diffuse) {
			texBlobJobs.set(blobId, {
				blobId,
				ddsFmt: 'BC7',
				isSrgb: true,
				width: splat.textureSize,
				height: splat.textureSize,
				slices: 1,
				srcSlices: 1,
				levelCount: splat.textureLevels,
				firstLevel: 0,
				texWidth: splat.textureSize,
				texHeight: splat.textureSize,
				dropAlpha: false,
				dropLinearAlpha: false,
				isNormal: false,
			});
		}
		for (const blobId of splat.normal) {
			texBlobJobs.set(blobId, {
				blobId,
				ddsFmt: 'BC7',
				isSrgb: false,
				width: splat.textureSize,
				height: splat.textureSize,
				slices: 1,
				srcSlices: 1,
				levelCount: splat.textureLevels,
				firstLevel: 0,
				texWidth: splat.textureSize,
				texHeight: splat.textureSize,
				dropAlpha: false,
				dropLinearAlpha: false,
				isNormal: true,
			});
		}
		splat.textureFormat = 'rgba8';
	}

	// Read archive file headers to map each blob to its archive path + original member path
	const archiveHandles = new Map<number, Awaited<ReturnType<typeof open>>>();
	const archiveHeaders = new Map<number, { dataOffset: number; byOffset: Map<number, string> }>();
	for (const [idx, ar] of manifest.archives.entries()) {
		const arPath = join(src, ar.name);
		// oxlint-disable-next-line eslint/no-await-in-loop -- small archive count
		const { header, dataOffset } = await readCzarHeader(arPath);
		const byOffset = new Map<number, string>();
		for (const f of header.files) {
			byOffset.set(f.offset, f.path);
		}
		archiveHeaders.set(idx, { dataOffset, byOffset });
		// oxlint-disable-next-line eslint/no-await-in-loop -- open archive handles
		archiveHandles.set(idx, await open(arPath, 'r'));
	}

	const readStoredBlob = async (blob: BlobRecord): Promise<Uint8Array> => {
		const fh = archiveHandles.get(blob.archive)!;
		const { dataOffset } = archiveHeaders.get(blob.archive)!;
		const buf = Buffer.allocUnsafe(blob.length);
		await fh.read(buf, 0, blob.length, dataOffset + blob.offset);
		return buf;
	};

	const stats = {
		texOrig: 0,
		texNew: 0,
		texCount: 0,
		geomOrig: 0,
		geomNew: 0,
		geomChanged: 0,
		otherOrig: 0,
	};
	const newBlobs: { record: BlobRecord; bytes: Uint8Array; origPath: string; origArchive: number }[] = [];
	const pool = new AvifWorkerPool(options.workers);

	try {
		const t0 = performance.now();
		// Process blobs archive-by-archive with bounded concurrency to keep memory modest
		const BATCH = options.workers * 4;
		for (let start = 0; start < blobs.length; start += BATCH) {
			const end = Math.min(blobs.length, start + BATCH);
			const slice = Array.from({ length: end - start }, (_, k) => start + k);
			// oxlint-disable-next-line eslint/no-await-in-loop -- bounded memory batching
			const batchResults = await Promise.all(
				slice.map(async (blobId) => {
					const b = blobs[blobId];
					const stored = await readStoredBlob(b);
					const origPath = archiveHeaders.get(b.archive)!.byOffset.get(b.offset)!;
					const job = texBlobJobs.get(blobId);
					if (job !== undefined) {
						stats.texOrig += b.length;
						stats.texCount++;
						const rawBc = b.codec === BlobCodec.Zstd ? zstdDecompressSync(stored) : stored;
						const targetRawLen = rgbaMipChainBytes(job.width, job.height, job.slices, job.levelCount);
						if (job.ddsFmt === 'BC6H') {
							const avifHdr = await encodeProbe(rawBc, job, pool, 45, Math.min(options.speed, 5));
							stats.texNew += avifHdr.byteLength;
							return {
								record: { ...b, codec: BlobCodec.Avif, length: avifHdr.byteLength, rawLength: targetRawLen },
								bytes: avifHdr,
								origPath,
								origArchive: b.archive,
							};
						}

						const topRgba = decodeTopLevelRgba(rawBc, job.ddsFmt, job.width, job.height, job.slices);
						let workerJob: AvifWorkerJob;
						if (job.isSrgb) {
							const isLargeSky = job.texWidth >= 4096 || job.texHeight >= 4096;
							const q = isLargeSky ? Math.max(36, options.srgbQuality - 8) : options.srgbQuality;
							workerJob = {
								jobKind: 0,
								q0: q,
								q1: q,
								q2: job.dropAlpha ? 1 : 0,
								q3: 0,
								speed: isLargeSky ? Math.min(options.speed, 5) : options.speed,
								width: job.width,
								totalHeight: job.height * job.slices,
								pixels: topRgba,
							};
						} else if (job.isNormal) {
							const normQ = Math.min(100, options.linearQuality + 4);
							const auxQ = Math.max(24, options.linearQuality - 6);
							workerJob = {
								jobKind: 1,
								q0: normQ,
								q1: normQ,
								q2: auxQ,
								q3: job.dropLinearAlpha ? 0 : auxQ,
								speed: options.speed,
								width: job.width,
								totalHeight: job.height * job.slices,
								pixels: topRgba,
							};
						} else {
							workerJob = {
								jobKind: 1,
								q0: options.linearQuality,
								q1: options.linearQuality,
								q2: options.linearQuality,
								q3: job.dropLinearAlpha ? 0 : options.linearQuality,
								speed: options.speed,
								width: job.width,
								totalHeight: job.height * job.slices,
								pixels: topRgba,
							};
						}
						const encodedPayload = await pool.encode(workerJob);
						const avifContainer = wrapWorkerPayload(encodedPayload, job);
						let finalBytes: Uint8Array = avifContainer;
						let finalCodec: BlobCodec = BlobCodec.Avif;
						// Fallback to Zstd RGBA8 only for tiny textures where AVIF header exceeds raw Zstd
						if (job.width <= 32 && job.height <= 32) {
							const fullRgba =
								job.levelCount > 1
									? generateRgbaMipChain(topRgba, job.width, job.height, job.slices, job.levelCount, job.isSrgb)
									: topRgba;
							const z = zstdCompressSync(fullRgba, {
								params: { [constants.ZSTD_c_compressionLevel]: 19 },
							});
							if (z.byteLength < finalBytes.byteLength) {
								finalBytes = z;
								finalCodec = BlobCodec.Zstd;
							}
						}
						stats.texNew += finalBytes.byteLength;
						return {
							record: { ...b, codec: finalCodec, length: finalBytes.byteLength, rawLength: targetRawLen },
							bytes: finalBytes,
							origPath,
							origArchive: b.archive,
						};
					}

					if (b.kind === BlobKind.Geometry) {
						stats.geomOrig += b.length;
						const raw = b.codec === BlobCodec.Zstd ? zstdDecompressSync(stored) : stored;
						const optRaw = optimizeGeometryRaw(raw);
						if (optRaw !== null) {
							const optZst = zstdCompressSync(optRaw, {
								params: { [constants.ZSTD_c_compressionLevel]: 19 },
							});
							if (optZst.byteLength < b.length) {
								stats.geomNew += optZst.byteLength;
								stats.geomChanged++;
								return {
									record: { ...b, codec: BlobCodec.Zstd, length: optZst.byteLength, rawLength: optRaw.byteLength },
									bytes: optZst,
									origPath,
									origArchive: b.archive,
								};
							}
						}
						stats.geomNew += b.length;
						return { record: { ...b }, bytes: stored, origPath, origArchive: b.archive };
					}

					stats.otherOrig += b.length;
					return { record: { ...b }, bytes: stored, origPath, origArchive: b.archive };
				}),
			);
			newBlobs.push(...batchResults);
			if (end % 1000 < BATCH || end === blobs.length) {
				const sec = ((performance.now() - t0) / 1000).toFixed(1);
				console.log(
					`[${sec}s] processed ${end}/${blobs.length} blobs | tex ${(stats.texOrig / 1e6).toFixed(1)}->${(stats.texNew / 1e6).toFixed(1)} MB | geom ${(stats.geomOrig / 1e6).toFixed(1)}->${(stats.geomNew / 1e6).toFixed(1)} MB`,
				);
			}
		}
	} finally {
		pool.close();
		for (const fh of archiveHandles.values()) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- closing file handles
			await fh.close();
		}
	}

	// Group blobs by their original archive index and repack each archive cleanly
	const byArchive = new Map<number, number[]>();
	for (let i = 0; i < newBlobs.length; i++) {
		const arIdx = newBlobs[i].origArchive;
		const list = byArchive.get(arIdx) ?? [];
		list.push(i);
		byArchive.set(arIdx, list);
	}

	const updatedArchives: ArchiveInfo[] = [];
	const updatedRecords: BlobRecord[] = newBlobs.map((x) => ({ ...x.record }));

	for (let arIdx = 0; arIdx < manifest.archives.length; arIdx++) {
		const ar = manifest.archives[arIdx];
		if (ar.role === 'core') {
			updatedArchives.push({ role: 'core', name: CORE_ARCHIVE });
			continue;
		}
		const blobIds = byArchive.get(arIdx) ?? [];
		const entries = blobIds.map((id) => ({ path: newBlobs[id].origPath, bytes: newBlobs[id].bytes }));
		const stemMatch = /^(.+?)(?:\.(\d+))?-[0-9a-f]{16}\.czar$/.exec(ar.name);
		const stem = stemMatch?.[1] ?? ar.name.replace(/\.czar$/, '');
		const part = stemMatch?.[2] !== undefined ? Number(stemMatch[2]) : null;
		const plan = planArchive(
			entries.map((e, i) => ({ path: e.path, size: e.bytes.byteLength, crc32: crc32(e.bytes), index: i })),
		);
		const id = createHash('sha256').update(plan.head).digest('hex').slice(0, ARCHIVE_ID_LENGTH);
		const nextName = archiveName(stem, part, id);
		const outPath = join(dst, nextName);
		// oxlint-disable-next-line eslint/no-await-in-loop -- sequential archive flush
		const written = await writeArchiveFromBlobs(outPath, entries);
		// Update blob offsets from plan
		for (const seg of plan.segments) {
			const blobId = blobIds[seg.source.index];
			updatedRecords[blobId].offset = seg.position - written.dataOffset;
		}
		updatedArchives.push({
			...ar,
			name: nextName,
			size: written.size,
			dataOffset: written.dataOffset,
		});
	}

	// Build core archive: updated tables + preserved core blobs
	const coreBlobIds = byArchive.get(0) ?? [];
	const coreEntries: { path: string; bytes: Uint8Array }[] = [];
	const newTexturesZst = zstdCompressSync(encodeTextureTable(texTable.samplers, texEntries), {
		params: { [constants.ZSTD_c_compressionLevel]: 19 },
	});
	const coreTablePaths = new Set<string>([CORE_PATHS.manifest, CORE_PATHS.blobs, CORE_PATHS.textures]);
	for (const [p, bytes] of coreFiles.entries()) {
		if (!coreTablePaths.has(p) && !p.startsWith('blobs/')) {
			coreEntries.push({ path: p, bytes });
		}
	}
	coreEntries.push({ path: CORE_PATHS.textures, bytes: newTexturesZst });
	for (const id of coreBlobIds) {
		coreEntries.push({ path: newBlobs[id].origPath, bytes: newBlobs[id].bytes });
	}

	// Plan core once to compute offsets of core blobs, then finalize blobs.bin & manifest
	const tempManifestBytes = zstdCompressSync(
		Buffer.from(JSON.stringify({ ...manifest, generation: '0'.repeat(32), archives: updatedArchives })),
		{ params: { [constants.ZSTD_c_compressionLevel]: 19 } },
	);
	const tempBlobsBytes = encodeBlobTable(updatedRecords);
	const prePlan = planArchive(
		[
			{ path: CORE_PATHS.manifest, bytes: tempManifestBytes },
			{ path: CORE_PATHS.blobs, bytes: tempBlobsBytes },
			...coreEntries,
		].map((e, i) => ({ path: e.path, size: e.bytes.byteLength, crc32: crc32(e.bytes), index: i })),
	);
	const coreBlobPathToOffset = new Map<string, number>();
	for (const seg of prePlan.segments) {
		coreBlobPathToOffset.set(seg.source.path, seg.position - prePlan.head.length);
	}
	for (const id of coreBlobIds) {
		updatedRecords[id].offset = coreBlobPathToOffset.get(newBlobs[id].origPath)!;
	}
	const finalBlobsBytes = encodeBlobTable(updatedRecords);
	const gen = createHash('sha256').update(finalBlobsBytes).update(newTexturesZst).digest('hex').slice(0, 32);
	const finalManifestBytes = zstdCompressSync(
		Buffer.from(JSON.stringify({ ...manifest, generation: gen, archives: updatedArchives })),
		{ params: { [constants.ZSTD_c_compressionLevel]: 19 } },
	);

	// Recompute exact core blob offsets with final manifest/blobs lengths
	const finalCoreList = [
		{ path: CORE_PATHS.manifest, bytes: finalManifestBytes },
		{ path: CORE_PATHS.blobs, bytes: finalBlobsBytes },
		...coreEntries,
	];
	const finalCorePlan = planArchive(
		finalCoreList.map((e, i) => ({ path: e.path, size: e.bytes.byteLength, crc32: crc32(e.bytes), index: i })),
	);
	for (const seg of finalCorePlan.segments) {
		coreBlobPathToOffset.set(seg.source.path, seg.position - finalCorePlan.head.length);
	}
	for (const id of coreBlobIds) {
		updatedRecords[id].offset = coreBlobPathToOffset.get(newBlobs[id].origPath)!;
	}
	// blobs.bin length is fixed (16 bytes per blob), so updating offsets preserves exact byte layout!
	finalCoreList[1] = { path: CORE_PATHS.blobs, bytes: encodeBlobTable(updatedRecords) };
	const coreOutPath = join(dst, CORE_ARCHIVE);
	const writtenCore = await writeArchiveFromBlobs(coreOutPath, finalCoreList);
	const coreBr = brotliCompressSync(await readFile(coreOutPath), {
		params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
	});
	await writeFile(join(dst, CORE_BROTLI), coreBr);

	// Copy pre-baked tour/ if present
	const srcTour = join(src, TOUR_DIR);
	if (existsSync(srcTour)) {
		await cp(srcTour, join(dst, TOUR_DIR), { recursive: true });
	}

	const totalOrig = stats.texOrig + stats.geomOrig + stats.otherOrig;
	const totalNew = stats.texNew + stats.geomNew + stats.otherOrig;
	console.log('\n=== PACKAGE OPTIMIZATION COMPLETE ===');
	console.log({
		targetDir: dst,
		textures: `${(stats.texOrig / 1e6).toFixed(2)} -> ${(stats.texNew / 1e6).toFixed(2)} MB (${(stats.texOrig / stats.texNew).toFixed(1)}x)`,
		geometry: `${(stats.geomOrig / 1e6).toFixed(2)} -> ${(stats.geomNew / 1e6).toFixed(2)} MB (${stats.geomChanged} optimized)`,
		coreBr11: `${(coreBr.byteLength / 1e3).toFixed(1)} KB (core.czar ${(writtenCore.size / 1e3).toFixed(1)} KB)`,
		totalBlobs: `${(totalOrig / 1e6).toFixed(2)} -> ${(totalNew / 1e6).toFixed(2)} MB (${(totalOrig / totalNew).toFixed(1)}x smaller)`,
	});
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [, , sourceDir, targetDir, srgbQ, linQ, spd, wk] = process.argv;
	if (!sourceDir || !targetDir) {
		console.error('usage: node optimize-package.ts <sourceDir> <targetDir> [srgbQ=60] [linQ=52] [speed=8] [workers=12]');
		process.exit(1);
	}
	await optimizePackage({
		sourceDir,
		targetDir,
		srgbQuality: Number(srgbQ ?? 60),
		linearQuality: Number(linQ ?? 52),
		speed: Number(spd ?? 8),
		workers: Number(wk ?? 12),
	});
}
