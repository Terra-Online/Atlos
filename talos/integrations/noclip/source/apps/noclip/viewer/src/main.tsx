/**
 * lightweight bootstrapper: checks for an offline-baked `tour/manifest.json` before importing React,
 * TypeGPU, or the WebGPU 3D viewer, keeping cold tour traffic well below 1/500 of the full 3D package while
 * allowing one-click handoff into full 3D noclip or local-folder mode.
 *
 * @module
 */

import { TOUR_MANIFEST, type TourManifest, parseTourManifest } from '@endfield/noclip-format/tour';

import { type TourCameraPose, tourPackageBase } from './tour/tour-math.ts';

const root = document.getElementById('root');
if (root === null) {
	throw new Error('#root is missing');
}

const setModeParam = (mode: '3d' | null, level?: string | null): void => {
	const url = new URL(location.href);
	if (mode === null) {
		url.searchParams.delete('mode');
	} else {
		url.searchParams.set('mode', mode);
		url.searchParams.delete('probe');
	}
	if (level !== undefined && level !== null && !url.searchParams.has('level')) {
		url.searchParams.set('level', level);
	}
	history.replaceState(null, '', url);
};

const fetchTour = async (baseUrl: string): Promise<{ manifest: TourManifest; bytes: number } | null> => {
	try {
		const res = await fetch(`${baseUrl}${TOUR_MANIFEST}`, { cache: 'no-cache' });
		if (!res.ok) {
			return null;
		}
		const text = await res.text();
		const manifest = parseTourManifest(JSON.parse(text));
		return { manifest, bytes: new TextEncoder().encode(text).byteLength };
	} catch {
		return null;
	}
};

let unmountCurrent: (() => void) | null = null;

const enter3d = async (options?: {
	initialCamera?: TourCameraPose;
	skipInitialRemote?: boolean;
	tour?: { packageParam: string; baseUrl: string; manifest: TourManifest; bytes: number };
}): Promise<void> => {
	unmountCurrent?.();
	unmountCurrent = null;
	const { mount3d } = await import('./boot-3d.tsx');
	const tour = options?.tour;
	unmountCurrent = mount3d(root, {
		initialCamera: options?.initialCamera,
		skipInitialRemote: options?.skipInitialRemote,
		onBackToTour:
			tour === undefined
				? undefined
				: () => {
						setModeParam(null);
						void enterTour(tour.packageParam, tour.baseUrl, tour.manifest, tour.bytes);
					},
	});
};

const enterTour = async (
	packageParam: string,
	baseUrl: string,
	manifest: TourManifest,
	manifestBytes: number,
): Promise<void> => {
	unmountCurrent?.();
	unmountCurrent = null;
	const { mountTour } = await import('./tour/tour-view.ts');
	const initialProbeId = new URL(location.href).searchParams.get('probe');
	unmountCurrent = mountTour({
		root,
		packageParam,
		baseUrl,
		manifest,
		manifestBytes,
		initialProbeId,
		onUnlock3d: ({ pose, openLocal }) => {
			setModeParam('3d', manifest.level);
			void enter3d({
				initialCamera: openLocal ? undefined : pose,
				skipInitialRemote: openLocal,
				tour: { packageParam, baseUrl, manifest, bytes: manifestBytes },
			});
		},
	});
};

const boot = async (): Promise<void> => {
	const params = new URL(location.href).searchParams;
	const packageParam = params.get('package');
	const mode = params.get('mode');
	if (packageParam !== null && mode !== '3d') {
		const baseUrl = tourPackageBase(packageParam);
		const tour = await fetchTour(baseUrl);
		if (tour !== null) {
			await enterTour(packageParam, baseUrl, tour.manifest, tour.bytes);
			return;
		}
	}
	await enter3d();
};

void boot();
