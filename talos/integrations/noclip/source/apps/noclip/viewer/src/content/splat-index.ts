import {
	type SplatPage,
	TERRAIN_SPLAT_CELLS,
	TERRAIN_SURFACE_BORDER,
	TERRAIN_SURFACE_TEXELS,
} from '@endfield/noclip-format/terrain';

/**
 * The renderer pins the diffuse and normal maps of each index entry. Keep
 * original ordinals for every possible non-zero contribution, including a
 * one-texel apron for filtering and coordinate rounding at cell boundaries.
 * The fourth weight is computed in the shader, not stored in control alpha.
 */
export const splatIndex = ({ index, control, side, cells }: SplatPage): Uint8Array<ArrayBuffer> => {
	const result = new Uint8Array(index);
	if (side !== TERRAIN_SURFACE_TEXELS || cells !== TERRAIN_SPLAT_CELLS) {
		return result;
	}
	const span = (side - 2 * TERRAIN_SURFACE_BORDER) / cells;
	const pixels = new DataView(control.buffer, control.byteOffset, control.byteLength);
	for (let cell = 0; cell < cells * cells; cell++) {
		const at = cell * 4;
		const residual = result[at + 3];
		if (result[at] === residual && result[at + 1] === residual && result[at + 2] === residual) {
			continue;
		}
		const x = TERRAIN_SURFACE_BORDER + (cell % cells) * span;
		const y = TERRAIN_SURFACE_BORDER + Math.floor(cell / cells) * span;
		let seen = 0;
		for (let row = y - 1; row <= y + span; row++) {
			const start = row * side + x - 1;
			for (let i = start; i < start + span + 2; i++) {
				seen |= pixels.getUint32(i * 4, true);
			}
			if ((seen & 255) && (seen & 0xff00) && (seen & 0xff0000)) {
				break;
			}
		}
		for (let channel = 0; channel < 3; channel++) {
			if ((seen & (255 << (channel * 8))) === 0) {
				result[at + channel] = residual;
			}
		}
	}
	return result;
};
