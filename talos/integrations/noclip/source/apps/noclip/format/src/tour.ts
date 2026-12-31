/**
 * optional offline-baked panoramic light-field tour stored alongside a viewer package. lets a static host
 * serve a lightweight 360° + 6-DoF depth-reprojected entry before downloading `core.czar` or any 3D assets.
 *
 * @module
 */

import { PackageFormatError } from './errors.ts';
import type { Vec3 } from './values.ts';

/** directory inside a package holding pre-baked tour assets */
export const TOUR_DIR = 'tour';

/** relative path of a package's tour manifest */
export const TOUR_MANIFEST = `${TOUR_DIR}/manifest.json`;

/** current tour manifest schema version */
export const TOUR_VERSION = 1;

/**
 * one pre-baked 360° viewpoint: a 3×2 cubemap colour atlas (`+X, -X, +Y` on the top row; `-Y, +Z, -Z` on the
 * bottom row, matching Unity's left-handed frame) and an optional matching inverse-depth atlas for local
 * 6-DoF parallax reprojection
 */
export interface TourProbe {
	/** unique probe identifier */
	id: string;
	/** human-readable label */
	name: string;
	/** probe origin in Unity world coordinates, metres */
	position: Vec3;
	/** initial look yaw, radians (`0` faces `+Z`, positive turns towards `+X`) */
	yaw: number;
	/** initial look pitch, radians (positive looks up) */
	pitch: number;
	/** maximum local 6-DoF parallax offset from `position`, metres */
	parallaxRadius: number;
	/** edge length of one cubemap face, px */
	faceSize: number;
	/** relative path from the package root to the 3×2 cubemap colour atlas */
	color: string;
	/** relative path from the package root to the 3×2 inverse-depth atlas, or `null` for a pure skybox */
	depth: string | null;
	/** radial distance encoded as `1` in linear inverse-depth (`dist = depthNear / linear`), metres */
	depthNear: number;
	/** fallback sky/background distance where encoded depth reaches `0`, metres */
	depthFar: number;
}

/** a package's pre-baked tour manifest (`tour/manifest.json`) */
export interface TourManifest {
	version: typeof TOUR_VERSION;
	/** probe id opened by default */
	start: string;
	/** level id passed when unlocking full 3D mode, or `null` */
	level: string | null;
	probes: readonly TourProbe[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const expectString = (value: unknown, field: string): string => {
	if (typeof value !== 'string' || value.length === 0) {
		throw new PackageFormatError(`tour manifest: expected non-empty string for ${field}`);
	}
	return value;
};

const expectNumber = (value: unknown, field: string): number => {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new PackageFormatError(`tour manifest: expected finite number for ${field}`);
	}
	return value;
};

const expectRelativePath = (value: unknown, field: string): string => {
	const path = expectString(value, field);
	if (path.startsWith('/') || path.includes('..') || path.includes('\\')) {
		throw new PackageFormatError(`tour manifest: unsafe path for ${field}: ${path}`);
	}
	return path;
};

const parseVec3 = (value: unknown, field: string): Vec3 => {
	if (!Array.isArray(value) || value.length !== 3) {
		throw new PackageFormatError(`tour manifest: expected 3-element vector for ${field}`);
	}
	return [
		expectNumber(value[0], `${field}[0]`),
		expectNumber(value[1], `${field}[1]`),
		expectNumber(value[2], `${field}[2]`),
	];
};

const parseProbe = (value: unknown, index: number): TourProbe => {
	const prefix = `probes[${index}]`;
	if (!isRecord(value)) {
		throw new PackageFormatError(`tour manifest: expected object for ${prefix}`);
	}
	const faceSize = expectNumber(value.faceSize, `${prefix}.faceSize`);
	if (!Number.isInteger(faceSize) || faceSize <= 0) {
		throw new PackageFormatError(`tour manifest: expected positive integer for ${prefix}.faceSize`);
	}
	const parallaxRadius = expectNumber(value.parallaxRadius, `${prefix}.parallaxRadius`);
	if (parallaxRadius < 0) {
		throw new PackageFormatError(`tour manifest: expected non-negative ${prefix}.parallaxRadius`);
	}
	const depthNear = expectNumber(value.depthNear, `${prefix}.depthNear`);
	const depthFar = expectNumber(value.depthFar, `${prefix}.depthFar`);
	if (depthNear <= 0 || depthFar <= depthNear) {
		throw new PackageFormatError(`tour manifest: invalid depth range for ${prefix}`);
	}
	const depth =
		value.depth === null || value.depth === undefined
			? null
			: expectRelativePath(value.depth, `${prefix}.depth`);
	return {
		id: expectString(value.id, `${prefix}.id`),
		name: expectString(value.name, `${prefix}.name`),
		position: parseVec3(value.position, `${prefix}.position`),
		yaw: expectNumber(value.yaw, `${prefix}.yaw`),
		pitch: expectNumber(value.pitch, `${prefix}.pitch`),
		parallaxRadius,
		faceSize,
		color: expectRelativePath(value.color, `${prefix}.color`),
		depth,
		depthNear,
		depthFar,
	};
};

/**
 * validates a decoded JSON value as a {@link TourManifest}.
 *
 * @param value raw decoded JSON value
 * @returns the validated tour manifest
 * @throws {PackageFormatError} when the schema version, probe list, or any field is invalid
 */
export const parseTourManifest = (value: unknown): TourManifest => {
	if (!isRecord(value)) {
		throw new PackageFormatError('tour manifest: expected JSON object');
	}
	if (value.version !== TOUR_VERSION) {
		throw new PackageFormatError(`tour manifest: unsupported version ${String(value.version)}`);
	}
	if (!Array.isArray(value.probes) || value.probes.length === 0) {
		throw new PackageFormatError('tour manifest: expected at least one probe');
	}
	const probes = value.probes.map((probe, i) => parseProbe(probe, i));
	const ids = new Set<string>();
	for (const probe of probes) {
		if (ids.has(probe.id)) {
			throw new PackageFormatError(`tour manifest: duplicate probe id ${probe.id}`);
		}
		ids.add(probe.id);
	}
	const start = expectString(value.start, 'start');
	if (!ids.has(start)) {
		throw new PackageFormatError(`tour manifest: start probe ${start} is not in probes`);
	}
	const level = value.level === null || value.level === undefined ? null : expectString(value.level, 'level');
	return {
		version: TOUR_VERSION,
		start,
		level,
		probes,
	};
};
