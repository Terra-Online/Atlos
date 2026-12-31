import type { BlobRecord } from '@endfield/noclip-format/blob-table';
import { BlobKind } from '@endfield/noclip-format/blobs';
import { CORE_ARCHIVE_INDEX } from '@endfield/noclip-format/manifest';
import type { MaterialTable } from '@endfield/noclip-format/materials';
import type { TextureTable } from '@endfield/noclip-format/texture-table';

import { Slot } from '../../../viewer/src/looks/look.ts';
import { materialLooks } from '../../../viewer/src/looks/material-looks.ts';

/** A shared input stays full size if even one draw uses it for a special surface or alpha test. */
export function opaqueMaps(materials: MaterialTable, excluded: Set<number>): Set<number> {
	const allowed = new Set<number>();
	for (const [index, look] of materialLooks(materials).entries()) {
		if (look.volumeTexture !== null) excluded.add(look.volumeTexture);
		const m = materials.entries[index];
		const plain = m.status === 'ready' && m.motion === null && m.surface.kind === 'lit' &&
			m.surface.alphaClip === null && m.surface.blend === 'opaque' && look.queue === 'opaque' &&
			!m.surface.emission && !m.surface.foliage && !m.surface.vertexOffset;
		for (const [slot, id] of look.textures.entries()) {
			if (id === null) continue;
			const eligible = plain && (slot === Slot.Base || slot === Slot.Normal || slot === Slot.Mask || slot === Slot.TriMask);
			(eligible ? allowed : excluded).add(id);
		}
	}
	return allowed.difference(excluded);
}

/**
 * Orphans can be left behind by material conversion. Keep every possible
 * numeric slot in the original tables, including unsupported surfaces and
 * motion tracks. A false positive merely retains extra bytes. Cube probes,
 * water arrays and volume textures are never eligible. VAT may name textures
 * in binary animation blobs, so skip packages that carry animations.
 */
export function trimUnusedMaps(
	table: TextureTable, blobs: BlobRecord[], protectedIds: Set<number>, materials: MaterialTable, maxSide = 256,
): void {
	if (blobs.some((row) => row.kind === BlobKind.Animation)) return;
	const used = new Set(protectedIds);
	const visit = (value: unknown): void => {
		if (typeof value === 'number' && Number.isInteger(value)) used.add(value);
		else if (value && typeof value === 'object') {
			for (const member of Object.values(value)) visit(member);
		}
	};
	visit(materials);
	const unused = new Set<number>();
	for (let id = 0; id < table.count; id++) {
		if (!used.has(id)) unused.add(id);
	}
	limitMaterialMips(table, blobs, unused, maxSide);
}

/**
 * Rebase selected material maps onto an authored mip. This changes
 * resolution, never the encoding or channel data in a retained mip. Do not split a packed tail.
 * The scene and its blob table are private copies made by the web packer.
 */
export function limitMaterialMips(table: TextureTable, blobs: BlobRecord[], allowed: Set<number>, maxSide = 1024): void {
	const uses = new Uint32Array(blobs.length);
	for (let id = 0; id < table.count; id++) {
		for (let i = 0; i < table.pieceCount(id); i++) uses[table.pieceBlob(id, i)]++;
	}
	for (const id of allowed) {
		const entry = table.entry(id);
		if (entry?.status !== 'ready' || entry.kind !== '2d') continue;
		const side = Math.max(entry.width, entry.height);
		if (side <= maxSide) continue;
		const skip = Math.ceil(Math.log2(side / maxSide));
		const cut = entry.pieces.findIndex(p => p.firstLevel < skip);
		if (cut <= 0) continue;
		const replacement = entry.pieces[cut - 1];
		if (replacement.firstLevel !== skip || blobs[replacement.blob].archive === CORE_ARCHIVE_INDEX) continue;
		const removed = entry.pieces.slice(cut);
		if (removed.length !== skip || removed.some(({ blob, levelCount }) => levelCount !== 1 ||
			uses[blob] !== 1 || blobs[blob].kind !== BlobKind.Texture || blobs[blob].archive === CORE_ARCHIVE_INDEX)) continue;

		// Keep numeric ids stable across geometry and boot tables. Unused ids share the
		// retained member's physical rank, so the packer omits the original bytes entirely.
		for (const { blob } of removed) blobs[blob] = { ...blobs[replacement.blob] };
		entry.pieces.length = cut;
		for (const piece of entry.pieces) piece.firstLevel -= skip;
		entry.width = Math.max(1, entry.width >> skip);
		entry.height = Math.max(1, entry.height >> skip);
		entry.mipCount -= skip;
		entry.droppedMips = (entry.droppedMips ?? 0) + skip;
	}
}
