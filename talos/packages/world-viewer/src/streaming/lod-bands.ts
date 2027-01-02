import type { ChainSlot } from '../render/meshes/mesh-buckets.ts';

type Band = Pick<
	ChainSlot,
	'lod' | 'minSquared' | 'maxSquared' | 'maxRelative' | 'gpuCullable' | 'hiddenBy' | 'shadowOnly' | 'casterBits'
>;

// Preserve all exterior boundaries. Matching both sides by the same f32
// edge keeps multi-material surfaces, casters and indirect draws together.
const remap = <T extends Band>(slots: T[], curve: (edge: number) => number): T[] => {
	if (slots.length < 2 || slots.some((s) => !s.gpuCullable || s.hiddenBy !== null)) return slots;
	const shifted = new Map<number, number>();
	for (const s of slots) {
		const edge = s.minSquared;
		if (edge <= 0 || !Number.isFinite(edge) || s.shadowOnly || shifted.has(edge)) continue;
		if (slots.some((other) => !other.shadowOnly && other.lod !== s.lod && other.maxSquared === edge)) {
			const next = curve(edge);
			if (next !== edge) shifted.set(edge, next);
		}
	}
	if (!shifted.size) return slots;
	for (const s of slots) {
		if ((shifted.get(s.minSquared) ?? s.minSquared) >= (shifted.get(s.maxSquared) ?? s.maxSquared)) return slots;
	}
	return slots.map((slot) => {
		const minSquared = shifted.get(slot.minSquared) ?? slot.minSquared;
		const maxSquared = shifted.get(slot.maxSquared) ?? slot.maxSquared;
		return { ...slot, minSquared, maxSquared, maxRelative: Math.sqrt(maxSquared) };
	});
};

// Under pressure the larger meshes still simplify below a quarter of the view.
export const motionBands = <T extends Band>(slots: T[]): T[] =>
	remap(slots, (edge) => edge >= 0.25 ** 2 ? edge : (edge * 2) / (1 + edge * 16));

export const detailBands = <T extends Band>(slots: T[], plants: boolean): T[] => {
	if (slots.length < 2 || slots.some((s) => s.shadowOnly || s.casterBits !== slots[0].casterBits)) return slots;
	const end = Math.sqrt(slots.reduce((n, s) => Math.min(n, s.minSquared), Infinity));
	if (!Number.isFinite(end)) return slots;
	// Map only the span above the final cutoff. For props leave sub-1% edges
	// alone. For dense grass keep distant cards and compress only the close
	// bands towards 5% of the image height. Both curves remain increasing.
	const floor = Math.max(end, plants ? 0.05 : 0.01);
	return remap(slots, (edge) => {
		const t = Math.sqrt(edge);
		if (t <= floor) return edge;
		return Math.fround((floor + (t - floor) / (plants ? 32 : 10)) ** 2);
	});
};

export const propBands = (slots: ChainSlot[]): ChainSlot[] => detailBands(slots, false);
export const plantBands = (slots: ChainSlot[]): ChainSlot[] => detailBands(slots, true);
