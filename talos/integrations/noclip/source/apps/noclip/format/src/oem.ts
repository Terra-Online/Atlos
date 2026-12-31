import type { BlobRecord } from './blob-table.ts';
import { BlobKind } from './blobs.ts';
import type { PackageManifest } from './manifest.ts';
import type { ControlDriver, MissionInfo, SceneControl, StatesInfo } from './states.ts';
import type { Vec3 } from './values.ts';

/** version of the static companion data and cross-window message contract */
export const OEM_VERSION = 1;

/** first-view hints are a single bounded round trip before general streaming */
export const FOCUS_BYTES = 768 * 1024;
/** limit companion size even for views with hundreds of small details */
export const FOCUS_MEMBERS = 128;

/**
 * @param ids ordered first-view hints from a companion or a bake checkpoint
 * @param blobs the selected scene's actual member table
 * @returns whether the hints fit the first-view budget and name streamable kinds
 */
export const validFocus = (
	ids: readonly number[],
	blobs: readonly Pick<BlobRecord, 'kind' | 'length'>[],
): boolean => {
	if (ids.length > FOCUS_MEMBERS) {
		return false;
	}
	let bytes = 0;
	for (const id of ids) {
		const record = blobs[id];
		if (
			!record ||
			(record.kind !== BlobKind.Instances &&
				record.kind !== BlobKind.Foliage &&
				record.kind !== BlobKind.Geometry &&
				record.kind !== BlobKind.Texture)
		) {
			return false;
		}
		bytes += record.length;
	}
	return bytes <= FOCUS_BYTES;
};

/** Stable IDs keep companion data independent of package table ordering. */
export interface PointCondition {
	alternatives: { control: string; mask: number }[][];
}
export interface CompanionControl extends Omit<SceneControl, 'category' | 'story' | 'levels' | 'source'> {
	category: string;
	levelTags: number[];
	source: { kind: 'user' };
	story: { role: 'quest' | 'mission'; mission: string; step: number | null } | null;
}

/** Append companion-only story controls without changing any package index. */
export const companionStates = (
	base: StatesInfo,
	companion: Pick<Companion, 'controls' | 'missions'>,
): StatesInfo => {
	const missions = [...base.missions];
	for (const mission of companion.missions) {
		if (!missions.some((entry) => entry.id === mission.id)) {
			missions.push(mission);
		}
	}
	const categories = [...base.categories];
	const controls = [...base.controls];
	for (const extra of companion.controls) {
		if (controls.some((control) => control.id === extra.id)) {
			continue;
		}
		let category = categories.findIndex((entry) => entry.id === extra.category);
		if (category < 0) {
			category = categories.length;
			categories.push({
				id: extra.category,
				title: extra.category === 'story' ? 'Quests and missions' : extra.category,
				note: null,
			});
		}
		const { levelTags: _tags, story, ...rest } = extra;
		const mission = story === null ? -1 : missions.findIndex((entry) => entry.id === story.mission);
		if (story !== null && mission < 0) {
			throw new Error(`missing companion mission ${story.mission}`);
		}
		controls.push({ ...rest, category, levels: [], story: story === null ? null : { ...story, mission } });
	}
	return { ...base, missions, categories, controls };
};

/** Convert wire IDs to the package's indexes; unknown picks are rejected. */
export const pointPicks = (
	controls: readonly SceneControl[],
	picks: Readonly<Record<string, number>>,
): Map<number, number> => {
	const result = new Map<number, number>();
	for (const [id, value] of Object.entries(picks)) {
		const index = controls.findIndex((control) => control.id === id);
		if (index < 0) {
			throw new Error(`unknown companion control ${id}`);
		}
		result.set(index, value);
	}
	return result;
};

export const pointValues = (
	controls: readonly SceneControl[],
	values: readonly number[],
): Record<string, number> =>
	Object.fromEntries(controls.map((control, index) => [control.id, values[index]]));

/** one immutable OEM preview release; all paths are relative to this catalog */
export interface Catalog {
	format: 'oem-noclip';
	version: typeof OEM_VERSION;
	release: string;
	source: PackageManifest['source'];
	packages: Record<
		string,
		{
			path: string;
			generation: string;
			version: number;
			coreSha256?: string;
			/** SHA-256 of the optional decoded boot archive for this exact core */
			bootSha256?: string;
		}
	>;
	files: Record<string, string>;
	pointIndex: Record<string, string>;
	/** Lets the viewer start the correct core in parallel with the companion, even for mixed subregions. */
	pointScenes?: Record<string, string>;
	/** source-authored routing and floor volumes, relative to this catalog */
	navigation?: string;
	framing?: { version: 3 | 4 | 5 | 6 | 7; profile: 'completed'; points: number };
}

/** an authored, validated selection of scene values */
export interface Preset {
	id: string;
	label: string;
	picks: Record<string, number>;
	satisfies: boolean;
}

/** A completed-profile camera pose bound to scene generation and effective visibility. */
export interface PointView {
	key: string;
	position: Vec3;
	yaw: number;
	pitch: number;
	clear: boolean;
	/** Bounded first-view instance, mesh and colour mip reads in this generation's blob table. */
	focus?: number[];
	/** Only source-backed controls proven to obstruct this view before interaction. */
	interactions?: { control: string; label: string; before: number; after: number }[];
}

/** point metadata, separate from map marker tuples and renderer archives */
export interface Point {
	id: string;
	scene: string;
	level: string;
	region: string;
	subregion: string;
	tier: number;
	position: Vec3;
	condition: PointCondition | null;
	locks: { kind: string; quests: string[]; games: string[] }[];
	drivers: ControlDriver[];
	unknown: string[];
	presets: Preset[];
	view?: PointView;
	source: { path: string; kind: string; createState: number | null };
}

/** one subregion's lightweight metadata; controls include point-only quest states */
export interface Companion {
	version: typeof OEM_VERSION;
	release: string;
	controls: CompanionControl[];
	missions: MissionInfo[];
	labels: Record<string, Record<string, string>>;
	points: Point[];
}

const object = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const dictionary = (value: unknown): value is Record<string, string> =>
	object(value) && Object.values(value).every((v) => typeof v === 'string');
const numbers = (value: unknown): value is Record<string, number> =>
	object(value) && Object.values(value).every((v) => Number.isInteger(v) && Number(v) >= 0 && Number(v) < 32);
const strings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((v) => typeof v === 'string');
const relative = (value: string): boolean =>
	!value.startsWith('/') && !value.includes('..') && /^[A-Za-z0-9_./-]+$/.test(value);
/** @param value decoded pose @returns whether its framing key and camera values are valid */
export const isPointView = (value: unknown): value is PointView =>
	object(value) &&
	typeof value.key === 'string' &&
	/^noclip-point-view-v[34567]:[a-f0-9]{64}$/.test(value.key) &&
	Array.isArray(value.position) &&
	value.position.length === 3 &&
	value.position.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
	typeof value.yaw === 'number' &&
	Number.isFinite(value.yaw) &&
	typeof value.pitch === 'number' &&
	Number.isFinite(value.pitch) &&
	Math.abs(value.pitch) <= Math.PI / 2 &&
	typeof value.clear === 'boolean' &&
	(value.focus === undefined ||
		(Array.isArray(value.focus) &&
			value.focus.length <= FOCUS_MEMBERS &&
			value.focus.every((id) => Number.isSafeInteger(id) && Number(id) >= 0))) &&
	(value.interactions === undefined ||
		(Array.isArray(value.interactions) &&
			value.interactions.length <= 1 &&
			value.interactions.every(
				(item) =>
					object(item) &&
					typeof item.control === 'string' &&
					typeof item.label === 'string' &&
					Number.isInteger(item.before) &&
					Number(item.before) >= 0 &&
					Number(item.before) < 32 &&
					Number.isInteger(item.after) &&
					Number(item.after) >= 0 &&
					Number(item.after) < 32 &&
					item.before !== item.after,
			)));

const validPoint = (value: unknown): value is Point => {
	if (
		!object(value) ||
		!['id', 'scene', 'level', 'region', 'subregion'].every((key) => typeof value[key] === 'string') ||
		!Number.isInteger(value.tier) ||
		!Array.isArray(value.position) ||
		value.position.length !== 3 ||
		!value.position.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
		!strings(value.unknown) ||
		(value.view !== undefined && !isPointView(value.view))
	) {
		return false;
	}
	if (
		value.condition !== null &&
		(!object(value.condition) ||
			!Array.isArray(value.condition.alternatives) ||
			!value.condition.alternatives.every(
				(alt) =>
					Array.isArray(alt) &&
					alt.every((r) => object(r) && typeof r.control === 'string' && Number.isInteger(r.mask)),
			))
	) {
		return false;
	}
	return (
		Array.isArray(value.presets) &&
		value.presets.length > 0 &&
		value.presets.every(
			(p) =>
				object(p) &&
				typeof p.id === 'string' &&
				typeof p.label === 'string' &&
				typeof p.satisfies === 'boolean' &&
				numbers(p.picks),
		) &&
		Array.isArray(value.locks) &&
		value.locks.every(
			(lock) => object(lock) && typeof lock.kind === 'string' && strings(lock.quests) && strings(lock.games),
		)
	);
};

/** only OEM origins can own a preview or supply its embedded minimap */
export const isOEMOrigin = (value: string): boolean => {
	try {
		const url = new URL(value);
		return (
			url.origin === value &&
			((url.protocol === 'https:' && /^(beta\.)?opendfieldmap\.(cn|org)$/.test(url.hostname)) ||
				(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
		);
	} catch {
		return false;
	}
};

/** @param value decoded JSON @returns whether its top-level release contract is recognized */
export const isCatalog = (value: unknown): value is Catalog => {
	return (
		object(value) &&
		value.format === 'oem-noclip' &&
		value.version === OEM_VERSION &&
		typeof value.release === 'string' &&
		object(value.source) &&
		typeof value.source.buildGuid === 'string' &&
		typeof value.source.contentHash === 'string' &&
		object(value.packages) &&
		Object.values(value.packages).every(
			(p) =>
				object(p) &&
				typeof p.path === 'string' &&
				relative(p.path) &&
				typeof p.generation === 'string' &&
				(p.coreSha256 === undefined ||
					(typeof p.coreSha256 === 'string' && /^[a-f0-9]{64}$/.test(p.coreSha256))) &&
				(p.bootSha256 === undefined ||
					(p.coreSha256 !== undefined &&
						typeof p.bootSha256 === 'string' &&
						/^[a-f0-9]{64}$/.test(p.bootSha256))) &&
				Number.isInteger(p.version),
		) &&
		dictionary(value.files) &&
		Object.values(value.files).every(relative) &&
		dictionary(value.pointIndex) &&
		(value.pointScenes === undefined || dictionary(value.pointScenes)) &&
		(value.navigation === undefined ||
			(typeof value.navigation === 'string' && relative(value.navigation))) &&
		(value.framing === undefined ||
			(object(value.framing) &&
				[3, 4, 5, 6, 7].includes(Number(value.framing.version)) &&
				value.framing.profile === 'completed' &&
				Number.isInteger(value.framing.points)))
	);
};

/** @param value decoded JSON @returns whether its companion envelope is recognized */
export const isCompanion = (value: unknown): value is Companion =>
	object(value) &&
	value.version === OEM_VERSION &&
	typeof value.release === 'string' &&
	Array.isArray(value.controls) &&
	value.controls.every(
		(c) =>
			object(c) &&
			['quest', 'mission'].includes(String(c.kind)) &&
			typeof c.id === 'string' &&
			typeof c.name === 'string' &&
			object(c.source) &&
			c.source.kind === 'user' &&
			typeof c.category === 'string' &&
			Array.isArray(c.levelTags) &&
			c.levelTags.every(Number.isInteger) &&
			(c.story === null ||
				(object(c.story) &&
					['quest', 'mission'].includes(String(c.story.role)) &&
					typeof c.story.mission === 'string' &&
					(c.story.step === null || (typeof c.story.step === 'number' && Number.isFinite(c.story.step))))) &&
			typeof c.assumption === 'string' &&
			Array.isArray(c.drivers) &&
			(c.place === null || object(c.place)) &&
			Number.isInteger(c.default) &&
			Number(c.default) >= 0 &&
			Number(c.default) < 32 &&
			Array.isArray(c.values) &&
			c.values.every(
				(v) =>
					object(v) &&
					Number.isInteger(v.value) &&
					Number(v.value) >= 0 &&
					Number(v.value) < 32 &&
					typeof v.label === 'string',
			) &&
			c.values.some((v) => object(v) && v.value === c.default),
	) &&
	Array.isArray(value.missions) &&
	value.missions.every((m) => object(m) && typeof m.id === 'string') &&
	object(value.labels) &&
	Object.values(value.labels).every(dictionary) &&
	Array.isArray(value.points) &&
	value.points.every(validPoint);
