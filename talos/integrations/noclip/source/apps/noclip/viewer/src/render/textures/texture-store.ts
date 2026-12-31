import { generateRgbaMipChain } from '@endfield/noclip-format/avif-texture';
import type { TextureTable } from '@endfield/noclip-format/texture-table';
import { type ReadyTexture, TEXTURE_FORMATS, textureLevelLayout } from '@endfield/noclip-format/textures';

import { sampler } from '../../gfx/samplers.ts';
import { type TexelWrite, uploadBatchEncoder, writeTexturesStaged } from '../../gfx/staged-write.ts';
import { type BlockImage, blockFormat } from '../../package/block-texture.ts';
import type { DecodedTexture, MipJump } from '../../package/decode-protocol.ts';
import type { ResidentTexture } from '../core/resident.ts';

interface PieceRef {
	texture: number;
	/** index into the texture's pieces, coarse (tail) first */
	index: number;
}

/** what a material bind group needs of a texture */
export interface TextureBinding {
	view: GPUTextureView;
	sampler: GPUSampler;
	/** changes whenever the view does, so bind groups can be rebuilt */
	version: number;
}

interface TextureState {
	/** texture id */
	id: number;
	entry: ReadyTexture;
	/** the GPU texture, or `null` before the tail arrives */
	gpu: GPUTexture | null;
	/** the GPU texture's binding, or `null` before the tail arrives */
	binding: TextureBinding | null;
	/** source level held as GPU level 0 */
	top: number;
	/** pieces integrated, counted from the tail; the GPU texture may still hold finer released levels */
	integrated: number;
	/** piece indices currently uploaded by the stream (omitting locally synthesized skipped mips) */
	residentPieces: Set<number>;
	/** decoded pieces waiting for a coarser one, by piece index */
	waiting: Map<number, Uint8Array<ArrayBuffer>>;
	/** bumped whenever the GPU texture changes */
	version: number;
	sampler: GPUSampler;
}

/** the view a texture of this kind is bound as */
const viewDimension = (kind: ReadyTexture['kind']): GPUTextureViewDimension => {
	switch (kind) {
		case 'cube': {
			return 'cube';
		}
		case '2d-array': {
			return '2d-array';
		}
		case '3d': {
			return '3d';
		}
		default: {
			return '2d';
		}
	}
};

const blockAligned = (value: number, block: number): number => Math.ceil(value / block) * block;

/** whether missing intermediate mip pieces can be synthesized locally from a finer arrived piece */
export const canSynthesizeMips = (entry: ReadyTexture): boolean =>
	!entry.authoredMips && (entry.format === 'rgba8unorm' || entry.format === 'rgba8unorm-srgb') && entry.kind !== '3d';

/**
 * texture residency for one package; integrated mips must form a contiguous run down to 1×1. binding versions
 * change when integration or eviction replaces a GPU texture.
 */
export class TextureStore {
	#device: GPUDevice;
	#table: TextureTable;
	/**
	 * the pieces each blob holds: the packer stores identical pieces once, so one blob can serve several
	 * textures
	 */
	#pieces = new Map<number, PieceRef[]>();
	#states = new Map<number, TextureState>();
	/** textures that lost pieces since the last {@link commit} */
	#released = new Set<TextureState>();
	/**
	 * GPU textures replaced since the last {@link commit}. bindings handed out before the stream update that
	 * replaced them are still in this frame's command buffer, so they're destroyed one commit later, by when
	 * every user has asked for its binding again
	 */
	#retired: GPUTexture[] = [];
	#retiring: GPUTexture[] = [];
	#supported: boolean;
	/** GPU bytes of integrated levels */
	bytes = 0;
	/** bumped whenever any texture's binding changes, so users can keep what they derived from bindings */
	version = 0;
	/** target longest mip side for new requests; 0 disables the limit */
	maxTexels = 0;
	/** by texture id: the {@link version} its binding last changed at (-1 before first change) */
	#changed: Int32Array;
	/** by texture id: {@link blendsLevels} (-1 unknown, 0 nearest, 1 linear) */
	#blends: Int8Array;
	/** by texture id: {@link integrated} count, kept in sync with {@link TextureState.integrated} */
	#integrated: Uint8Array;
	/** by texture id: cached result of {@link streamable} for 2D textures (`undefined` until first asked) */
	#streamable2d: (ReadyTexture | null | undefined)[];

	/**
	 * @param device the device
	 * @param table the package's texture table
	 * @param formats `bc` tells whether BC formats are available
	 */
	constructor(device: GPUDevice, table: TextureTable, formats: { bc: boolean }) {
		this.#device = device;
		this.#table = table;
		this.#supported = formats.bc;
		this.#changed = new Int32Array(table.count).fill(-1);
		this.#blends = new Int8Array(table.count).fill(-1);
		this.#integrated = new Uint8Array(table.count);
		this.#streamable2d = Array.from({ length: table.count });
		// from the piece records, so entries are only decoded once they're used
		for (let texture = 0; texture < table.count; texture++) {
			const count = table.pieceCount(texture);
			for (let index = 0; index < count; index++) {
				this.#pieces.getOrInsertComputed(table.pieceBlob(texture, index), () => []).push({ texture, index });
			}
		}
	}

	/**
	 * @param blob candidate first-view colour mip
	 * @returns whether this GPU can draw the mip tail without another piece
	 */
	canPrime(blob: number): boolean {
		return (
			this.#pieces
				.get(blob)
				?.some(({ texture, index }) => index === 0 && this.streamable(texture, '2d') !== null) ?? false
		);
	}

	/**
	 * @param id texture id
	 * @param kind the kind the caller binds it as
	 * @returns the entry if this viewer can stream it (that kind, a supported format, block-aligned size)
	 */
	streamable(id: number, kind: '2d' | 'cube' | '2d-array' | '3d'): ReadyTexture | null {
		if (kind === '2d' && id >= 0 && id < this.#streamable2d.length) {
			const cached = this.#streamable2d[id];
			if (cached !== undefined) {
				return cached;
			}
		}
		const entry = this.#table.entry(id);
		let result: ReadyTexture | null = null;
		if (entry?.status === 'ready' && entry.kind === kind) {
			const info = TEXTURE_FORMATS[entry.format];
			if (
				info !== undefined &&
				(info.blockWidth === 1 || this.#supported || (kind !== '3d' && blockFormat(entry.format))) &&
				entry.width % info.blockWidth === 0 &&
				entry.height % info.blockHeight === 0
			) {
				result = entry;
			}
		}
		if (kind === '2d' && id >= 0 && id < this.#streamable2d.length) {
			this.#streamable2d[id] = result;
		}
		return result;
	}

	/**
	 * @param id texture id
	 * @returns whether the texture's sampler blends neighbouring mip levels (Unity's trilinear filtering)
	 *   rather than taking the nearest; `true` for a texture that isn't in the table
	 */
	blendsLevels(id: number): boolean {
		if (id >= 0 && id < this.#blends.length) {
			const cached = this.#blends[id];
			if (cached !== -1) {
				return cached === 1;
			}
			const entry = this.#table.entry(id);
			const blends =
				entry?.status !== 'ready' || this.#table.samplers[entry.sampler]?.mipmapFilter !== 'nearest';
			this.#blends[id] = blends ? 1 : 0;
			return blends;
		}
		return true;
	}

	/**
	 * @param id texture id
	 * @returns its current GPU texture, or `null` before the tail arrives
	 */
	gpuTexture(id: number): GPUTexture | null {
		return this.#states.get(id)?.gpu ?? null;
	}

	/**
	 * @param id texture id
	 * @returns how many pieces (from the tail) are integrated
	 */
	integrated(id: number): number {
		return this.#integrated[id] ?? 0;
	}

	/**
	 * @param id texture id
	 * @param version a {@link version} the caller derived something from the binding at
	 * @returns whether the texture's binding is still the one it had at `version`. a binding about to shrink (a
	 *   piece released since the last {@link commit}) counts as unchanged until it does
	 */
	unchangedSince(id: number, version: number): boolean {
		return (this.#changed[id] ?? -1) <= version;
	}

	/**
	 * @param id texture id
	 * @returns the texture's binding (the same object until the view changes), or `null` before the tail
	 *   arrives
	 */
	binding(id: number): TextureBinding | null {
		const state = this.#states.get(id);
		if (state === undefined) {
			return null;
		}
		this.#shrink(state);
		return state.binding;
	}

	/** Describe just the requested block mip range. The package table and cached bytes stay native. */
	expansion(blob: number): BlockImage | undefined {
		if (this.#supported) {
			return undefined;
		}
		const ref = this.#pieces.get(blob)?.[0];
		if (!ref) {
			return undefined;
		}
		const entry = this.#table.entry(ref.texture);
		if (entry?.status !== 'ready' || !blockFormat(entry.format)) {
			return undefined;
		}
		const { firstLevel, levelCount } = entry.pieces[ref.index];
		const { width, height, depthOrArrayLayers } = textureLevelLayout(entry, firstLevel);
		return { format: entry.format, width, height, depthOrArrayLayers, levels: levelCount };
	}

	/**
	 * @param blob the piece about to decode
	 * @returns the mip gap the worker can fill. Shared blobs can have different dimensions or alpha rules.
	 */
	mipJump(blob: number): MipJump | undefined {
		const refs = this.#pieces.get(blob);
		if (refs?.length !== 1) {
			return undefined;
		}
		const { texture, index } = refs[0];
		const integrated = this.#integrated[texture];
		if (index <= integrated) {
			return undefined;
		}
		const entry = this.#table.entry(texture);
		if (entry?.status !== 'ready' || !canSynthesizeMips(entry)) {
			return undefined;
		}
		const piece = entry.pieces[index];
		if (piece.levelCount !== 1) {
			return undefined;
		}
		const top = integrated === 0 ? entry.mipCount : entry.pieces[integrated - 1].firstLevel;
		const layout = textureLevelLayout(entry, piece.firstLevel);
		return {
			width: layout.width,
			height: layout.height,
			slices: layout.depthOrArrayLayers,
			levels: top - piece.firstLevel,
			preserveAlphaCoverage: entry.format === 'rgba8unorm-srgb',
		};
	}

	/**
	 * takes a decoded piece; integrates it (and any waiting finer pieces) when the coarser ones are present.
	 *
	 * @param blob the piece's blob
	 * @param decoded the piece's level data
	 * @returns the residency; textures aren't pooled and the memory budget bounds them
	 */
	upload(blob: number, decoded: DecodedTexture): ResidentTexture {
		const data = new Uint8Array(decoded.data);
		for (const ref of this.#pieces.get(blob) ?? []) {
			const state = this.#state(ref.texture);
			this.#shrink(state);
			state.residentPieces.add(ref.index);
			if (ref.index < state.integrated) {
				continue;
			}
			if (ref.index > state.integrated && canSynthesizeMips(state.entry)) {
				this.#integrateDirectJump(state, ref.index, data, decoded.generatedLevels);
				// integrate any even finer pieces that were already waiting above the jumped piece
				const ready: Uint8Array<ArrayBuffer>[] = [];
				for (let index = state.integrated; ; index++) {
					const next = state.waiting.get(index);
					if (next === undefined) {
						break;
					}
					state.waiting.delete(index);
					ready.push(next);
				}
				if (ready.length > 0) {
					this.#integrate(state, ready);
				}
				continue;
			}
			state.waiting.set(ref.index, data);
			// every piece that can integrate now, into one GPU texture
			const ready: Uint8Array<ArrayBuffer>[] = [];
			for (let index = state.integrated; ; index++) {
				const next = state.waiting.get(index);
				if (next === undefined) {
					break;
				}
				state.waiting.delete(index);
				ready.push(next);
			}
			if (ready.length > 0) {
				this.#integrate(state, ready);
			}
		}
		return { kind: 'texture', bytes: data.byteLength };
	}

	/**
	 * @param id texture id
	 * @param index piece index, coarse (tail) first
	 * @returns whether the piece is decoded and held until a coarser one integrates
	 */
	waiting(id: number, index: number): boolean {
		return this.#states.get(id)?.waiting.has(index) ?? false;
	}

	/**
	 * @param blob candidate large detail piece
	 * @returns the coarse anchor only if the finest level can be removed
	 *   without invalidating another piece or interrupting an upgrade
	 */
	coarseAnchor(blob: number): number | null {
		const refs = this.#pieces.get(blob);
		if (refs?.length !== 1) {
			return null;
		}
		const { texture, index } = refs[0];
		if (!index || this.#integrated[texture] !== index + 1) {
			return null;
		}
		const state = this.#states.get(texture);
		return state && !state.waiting.size && state.residentPieces.has(index - 1)
			? state.entry.pieces[0].blob
			: null;
	}

	/**
	 * forgets a piece; the texture shrinks to the levels coarser than it before its next use.
	 *
	 * @param blob the piece's blob
	 */
	release(blob: number): void {
		for (const ref of this.#pieces.get(blob) ?? []) {
			const state = this.#states.get(ref.texture);
			if (state === undefined) {
				continue;
			}
			state.waiting.delete(ref.index);
			state.residentPieces.delete(ref.index);
			// finer integrated pieces lose their levels too; drop back to highest remaining resident piece below it
			if (ref.index < state.integrated) {
				let highest = -1;
				for (const idx of state.residentPieces) {
					if (idx < ref.index && idx > highest) {
						highest = idx;
					}
				}
				state.integrated = highest + 1;
				this.#integrated[ref.texture] = state.integrated;
				this.#released.add(state);
			}
		}
	}

	/**
	 * shrinks the textures that lost pieces since the last call, once however many pieces each lost. call once
	 * a frame, after the stream update; bindings from before the previous call are invalid afterwards.
	 */
	commit(): void {
		for (const texture of this.#retiring) {
			texture.destroy();
		}
		this.#retiring = this.#retired;
		this.#retired = [];
		if (this.#released.size > 0) {
			const batch: { encoder: GPUCommandEncoder | null } = { encoder: null };
			// A finer mip can arrive just before an older piece is evicted. Copy its
			// surviving levels after the pending upload, never on an earlier submit.
			const getEncoder = (): GPUCommandEncoder =>
				uploadBatchEncoder(this.#device, 'texture levels') ??
				(batch.encoder ??= this.#device.createCommandEncoder({ label: 'texture levels' }));
			for (const state of this.#released) {
				this.#shrink(state, getEncoder);
			}
			if (batch.encoder !== null) {
				this.#device.queue.submit([batch.encoder.finish()]);
			}
			this.#released.clear();
		}
	}

	/** frees every texture */
	destroy(): void {
		for (const state of this.#states.values()) {
			state.gpu?.destroy();
		}
		for (const texture of [...this.#retired, ...this.#retiring]) {
			texture.destroy();
		}
		this.#retired = [];
		this.#retiring = [];
		this.#states.clear();
		this.#released.clear();
		this.#changed.fill(-1);
		this.#integrated.fill(0);
		this.bytes = 0;
	}

	#state(id: number): TextureState {
		return this.#states.getOrInsertComputed(id, (): TextureState => {
			const entry = this.#table.entry(id);
			if (entry?.status !== 'ready') {
				throw new Error(`texture ${id} isn't ready`);
			}
			const expanded = !this.#supported && blockFormat(entry.format);
			return {
				id,
				// Keep the authored mip chain and sRGB interpretation after block expansion.
				entry: expanded ? { ...entry, format: expanded.format, authoredMips: true } : entry,
				gpu: null,
				binding: null,
				top: entry.mipCount,
				integrated: 0,
				residentPieces: new Set(),
				waiting: new Map(),
				version: 0,
				sampler: sampler(this.#device, this.#table.samplers[entry.sampler]),
			};
		});
	}

	#create(state: TextureState, top: number): GPUTexture {
		const { entry } = state;
		const layout = textureLevelLayout(entry, top);
		return this.#device.createTexture({
			label: `texture ${state.id}@${top}`,
			size: [layout.width, layout.height, layout.depthOrArrayLayers],
			dimension: entry.kind === '3d' ? '3d' : '2d',
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TEXTURE_FORMATS keys are WebGPU format names
			format: entry.format as GPUTextureFormat,
			mipLevelCount: entry.mipCount - top,
			usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC,
		});
	}

	/** swaps in `next` (holding levels `top…`), copying the levels both have from the current texture */
	#replace(
		state: TextureState,
		next: GPUTexture | null,
		top: number,
		batchEncoder?: () => GPUCommandEncoder,
	): void {
		const previous = state.gpu;
		const info = TEXTURE_FORMATS[state.entry.format];
		if (previous !== null && next !== null) {
			const batched = batchEncoder?.() ?? uploadBatchEncoder(this.#device, 'staged upload batch');
			const encoder = batched ?? this.#device.createCommandEncoder({ label: 'texture levels' });
			for (let level = Math.max(top, state.top); level < state.entry.mipCount; level++) {
				const layout = textureLevelLayout(state.entry, level);
				encoder.copyTextureToTexture(
					{ texture: previous, mipLevel: level - state.top },
					{ texture: next, mipLevel: level - top },
					[
						blockAligned(layout.width, info.blockWidth),
						blockAligned(layout.height, info.blockHeight),
						layout.depthOrArrayLayers,
					],
				);
			}
			if (batched === null) {
				this.#device.queue.submit([encoder.finish()]);
			}
		}
		this.bytes -= this.#levelBytes(state.entry, state.top);
		if (previous !== null) {
			this.#retired.push(previous);
		}
		state.gpu = next;
		state.top = next === null ? state.entry.mipCount : top;
		state.version++;
		this.version++;
		this.#changed[state.id] = this.version;
		state.binding =
			next === null
				? null
				: {
						view: next.createView({ dimension: viewDimension(state.entry.kind) }),
						sampler: state.sampler,
						version: state.version,
					};
		this.bytes += this.#levelBytes(state.entry, state.top);
	}

	/** drops levels of released pieces from the GPU texture */
	#shrink(state: TextureState, batchEncoder?: () => GPUCommandEncoder): void {
		const pieces = state.entry.pieces;
		const top = state.integrated === 0 ? state.entry.mipCount : pieces[state.integrated - 1].firstLevel;
		if (state.top >= top) {
			return;
		}
		this.#replace(state, state.integrated === 0 ? null : this.#create(state, top), top, batchEncoder);
	}

	#levelBytes(entry: ReadyTexture, top: number): number {
		let bytes = 0;
		for (let level = top; level < entry.mipCount; level++) {
			bytes += textureLevelLayout(entry, level).byteLength;
		}
		return bytes;
	}

	/**
	 * integrates a finer `rgba8` piece directly, synthesizing any skipped intermediate mip levels down to
	 * `state.top`
	 */
	#integrateDirectJump(
		state: TextureState,
		pieceIndex: number,
		data: Uint8Array<ArrayBuffer>,
		generatedLevels?: number,
	): void {
		const piece = state.entry.pieces[pieceIndex];
		const top = piece.firstLevel;
		const gapLevels = state.top - top;
		if (gapLevels <= 0) {
			state.integrated = Math.max(state.integrated, pieceIndex + 1);
			this.#integrated[state.id] = state.integrated;
			return;
		}
		const topLayout = textureLevelLayout(state.entry, top);
		// If a coarser level was evicted while this job decoded, the gap can have grown.
		const mipData =
			gapLevels > (generatedLevels ?? piece.levelCount)
				? generateRgbaMipChain(
						data.subarray(0, topLayout.byteLength),
						topLayout.width,
						topLayout.height,
						topLayout.depthOrArrayLayers,
						gapLevels,
						state.entry.format === 'rgba8unorm-srgb',
					)
				: data;
		const next = this.#create(state, top);
		this.#replace(state, next, top);
		const info = TEXTURE_FORMATS[state.entry.format];
		const writes: TexelWrite[] = [];
		let at = 0;
		for (let level = top; level < top + gapLevels; level++) {
			const layout = textureLevelLayout(state.entry, level);
			writes.push({
				destination: { texture: next, mipLevel: level - top },
				data: mipData.subarray(at, at + layout.byteLength),
				bytesPerRow: layout.bytesPerRow,
				rowsPerImage: layout.rowsPerImage,
				size: [
					blockAligned(layout.width, info.blockWidth),
					blockAligned(layout.height, info.blockHeight),
					layout.depthOrArrayLayers,
				],
			});
			at += layout.byteLength;
		}
		state.integrated = pieceIndex + 1;
		this.#integrated[state.id] = state.integrated;
		writeTexturesStaged(this.#device, writes);
	}

	/** integrates the next pieces in order, allocating the GPU texture once for all of them */
	#integrate(state: TextureState, pieces: readonly Uint8Array<ArrayBuffer>[]): void {
		const top = state.entry.pieces[state.integrated + pieces.length - 1].firstLevel;
		const next = this.#create(state, top);
		this.#replace(state, next, top);
		const info = TEXTURE_FORMATS[state.entry.format];
		const writes: TexelWrite[] = [];
		for (const data of pieces) {
			const piece = state.entry.pieces[state.integrated];
			let at = 0;
			for (let level = piece.firstLevel; level < piece.firstLevel + piece.levelCount; level++) {
				const layout = textureLevelLayout(state.entry, level);
				writes.push({
					destination: { texture: next, mipLevel: level - top },
					data: data.subarray(at, at + layout.byteLength),
					bytesPerRow: layout.bytesPerRow,
					rowsPerImage: layout.rowsPerImage,
					size: [
						blockAligned(layout.width, info.blockWidth),
						blockAligned(layout.height, info.blockHeight),
						layout.depthOrArrayLayers,
					],
				});
				at += layout.byteLength;
			}
			state.integrated++;
		}
		this.#integrated[state.id] = state.integrated;
		// the large levels in one staging buffer: written straight to the queue, they stall the main thread
		writeTexturesStaged(this.#device, writes);
	}
}
