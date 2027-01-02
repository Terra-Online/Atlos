/**
 * offline baker for pre-baked 360° + 6-DoF inverse-depth tour probes (`tour/manifest.json` + 3×2 AVIF
 * cubemap atlases). drives a running `pnpm --filter @atlos/world-viewer dev` instance through Chrome CDP to render all six 90°
 * cubemap faces per probe at full native quality (with vignette and per-face auto-exposure locked off so
 * cube edges stay seamless) plus matching metric inverse-depth faces, then stitches and encodes them with
 * `ffmpeg`.
 *
 * @module
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { CORE_ARCHIVE, CORE_PATHS, type PackageManifest } from '@atlos/world-format/manifest';
import {
	TOUR_DIR,
	TOUR_MANIFEST,
	TOUR_VERSION,
	type TourManifest,
	type TourProbe,
	parseTourManifest,
} from '@atlos/world-format/tour';
import type { Vec3 } from '@atlos/world-format/values';

/** input specification for one probe to bake */
export interface TourProbeSpec {
	id: string;
	name: string;
	position: Vec3;
	yaw: number;
	pitch: number;
	parallaxRadius: number;
}

interface CubemapFace {
	id: string;
	yaw: number;
	pitch: number;
}

// 3×2 atlas order matching `TOUR_CUBEMAP_FACES` in the viewer: [+X, -X, +Y] / [-Y, +Z, -Z]
const FACES: readonly CubemapFace[] = [
	{ id: 'px', yaw: Math.PI / 2, pitch: 0 },
	{ id: 'nx', yaw: -Math.PI / 2, pitch: 0 },
	{ id: 'py', yaw: 0, pitch: Math.PI / 2 },
	{ id: 'ny', yaw: 0, pitch: -Math.PI / 2 },
	{ id: 'pz', yaw: 0, pitch: 0 },
	{ id: 'nz', yaw: Math.PI, pitch: 0 },
];

/** options for {@link bakeTour} */
export interface BakeTourOptions {
	/** package directory where `tour/` will be written */
	packageDir: string;
	/** URL of the running viewer dev server (e.g. `http://127.0.0.1:5413`) */
	viewerUrl: string;
	/** package name passed to `?package=` */
	packageName: string;
	/** level id passed to `?level=` and saved in the tour manifest */
	level: string | null;
	/** edge length of one cubemap face, px */
	faceSize: number;
	/** AVIF CRF for colour atlases (lower is higher quality) */
	colorCrf: number;
	/** AVIF CRF for grayscale inverse-depth atlases */
	depthCrf: number;
	/** ordered probes to bake; the first becomes `manifest.start` */
	probes: readonly TourProbeSpec[];
}

const findChrome = (): string => {
	const candidates = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
		.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
		.flatMap((dir) => [
			join(dir, 'Google/Chrome/Application/chrome.exe'),
			join(dir, 'Microsoft/Edge/Application/msedge.exe'),
		]);
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}
	throw new Error('Chrome or Edge executable not found');
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

class CdpSession {
	readonly #ws: WebSocket;
	#nextId = 0;
	readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

	constructor(ws: WebSocket) {
		this.#ws = ws;
		ws.addEventListener('message', (ev) => {
			const parsed: unknown = JSON.parse(String(ev.data));
			if (!isRecord(parsed) || typeof parsed.id !== 'number') {
				return;
			}
			const entry = this.#pending.get(parsed.id);
			if (entry !== undefined) {
				this.#pending.delete(parsed.id);
				if (parsed.error !== undefined) {
					entry.reject(new Error(JSON.stringify(parsed.error)));
				} else {
					entry.resolve(parsed.result);
				}
			}
		});
	}

	send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
		const id = ++this.#nextId;
		return new Promise((res, rej) => {
			this.#pending.set(id, { resolve: res, reject: rej });
			this.#ws.send(JSON.stringify({ id, method, params }));
		});
	}

	async evalString(expression: string): Promise<string> {
		const raw = await this.send('Runtime.evaluate', {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (isRecord(raw) && isRecord(raw.exceptionDetails)) {
			throw new Error(`CDP eval error: ${String(raw.exceptionDetails.text)}`);
		}
		if (isRecord(raw) && isRecord(raw.result) && typeof raw.result.value === 'string') {
			return raw.result.value;
		}
		return '';
	}

	async screenshotPng(): Promise<Buffer> {
		const raw = await this.send('Page.captureScreenshot', { format: 'png' });
		if (!isRecord(raw) || typeof raw.data !== 'string') {
			throw new Error('CDP Page.captureScreenshot returned no image data');
		}
		return Buffer.from(raw.data, 'base64');
	}
}

const probeWsUrl = async (debugPort: number): Promise<string | null> => {
	try {
		const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
		const targets: unknown = await res.json();
		if (!Array.isArray(targets)) {
			return null;
		}
		for (const item of targets) {
			if (isRecord(item) && item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string') {
				return item.webSocketDebuggerUrl;
			}
		}
	} catch {
		// browser still starting
	}
	return null;
};

const waitForWsUrl = async (debugPort: number): Promise<string> => {
	for (let i = 0; i < 60; i++) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- sequential polling for CDP startup
		const found = await probeWsUrl(debugPort);
		if (found !== null) {
			return found;
		}
		// oxlint-disable-next-line eslint/no-await-in-loop -- polling delay
		await new Promise((r) => setTimeout(r, 250));
	}
	throw new Error('timed out waiting for Chrome CDP endpoint');
};

const stitchAndEncodeAvif = (
	facePaths: readonly string[],
	outputPath: string,
	crf: number,
	grayscale: boolean,
): void => {
	const inputs = facePaths.flatMap((p) => ['-i', p]);
	const layout = '0_0|w0_0|w0+w1_0|0_h0|w0_h0|w0+w1_h0';
	const filter = `[0:v][1:v][2:v][3:v][4:v][5:v]xstack=inputs=6:layout=${layout}`;
	execFileSync(
		'ffmpeg',
		[
			'-y',
			'-loglevel',
			'error',
			...inputs,
			'-filter_complex',
			filter,
			'-frames:v',
			'1',
			'-c:v',
			'libaom-av1',
			'-still-picture',
			'1',
			'-cpu-used',
			'5',
			'-crf',
			String(crf),
			'-b:v',
			'0',
			'-pix_fmt',
			grayscale ? 'gray' : 'yuv420p',
			'-colorspace',
			'bt709',
			'-color_primaries',
			'bt709',
			'-color_trc',
			'iec61966-2-1',
			'-f',
			'avif',
			outputPath,
		],
		{ stdio: 'inherit' },
	);
};

/**
 * renders and encodes all probes in `options.probes`, writing `tour/manifest.json` and `tour/probes/*.avif`
 * under `options.packageDir`.
 *
 * @param options baker configuration and probe list
 * @returns the written and validated {@link TourManifest}
 */
export const bakeTour = async (options: BakeTourOptions): Promise<TourManifest> => {
	const chrome = findChrome();
	const pkgDir = resolvePath(options.packageDir);
	const probesDir = join(pkgDir, TOUR_DIR, 'probes');
	await mkdir(probesDir, { recursive: true });
	const scratch = await mkdtemp(join(tmpdir(), 'endfield-tour-bake-'));
	const profile = join(scratch, 'chrome-profile');
	const debugPort = 9362;

	const child = spawn(
		chrome,
		[
			'--headless=new',
			`--remote-debugging-port=${debugPort}`,
			'--enable-unsafe-webgpu',
			'--ignore-gpu-blocklist',
			'--disable-gpu-vsync',
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-background-networking',
			`--window-size=${options.faceSize},${options.faceSize}`,
			`--user-data-dir=${profile}`,
			'about:blank',
		],
		{ stdio: 'ignore' },
	);

	try {
		const wsUrl = await waitForWsUrl(debugPort);
		const ws = new WebSocket(wsUrl);
		await new Promise<void>((res, rej) => {
			ws.addEventListener('open', () => res());
			ws.addEventListener('error', () => rej(new Error('CDP WebSocket failed')));
		});
		const cdp = new CdpSession(ws);
		await cdp.send('Page.enable');
		await cdp.send('Runtime.enable');
		await cdp.send('Emulation.setDeviceMetricsOverride', {
			width: options.faceSize,
			height: options.faceSize,
			deviceScaleFactor: 1,
			mobile: false,
		});

		const url = new URL(options.viewerUrl);
		url.searchParams.set('package', options.packageName);
		url.searchParams.set('mode', '3d');
		if (options.level !== null) {
			url.searchParams.set('level', options.level);
		}
		await cdp.send('Page.navigate', { url: url.href });

		const adapter = await cdp.evalString(`new Promise((resolve, reject) => {
			const t0 = performance.now();
			function check() {
				const v = window.viewer;
				if (v?.scene?.pkg && v.stats?.draws > 0) {
					const canvas = document.querySelector('canvas');
					const keep = new Set();
					for (let n = canvas; n; n = n.parentElement) keep.add(n);
					for (const el of document.querySelectorAll('body *')) {
						if (!keep.has(el) && !el.contains(canvas)) el.style.display = 'none';
					}
					v.camera.fovY = Math.PI / 2;
					resolve(v.stats.adapter);
					return;
				}
				if (performance.now() - t0 > 60000) return reject(new Error('viewer init timeout'));
				setTimeout(check, 200);
			}
			check();
		})`);
		console.log(`tour baker connected on GPU: ${adapter}`);

		const builtProbes: TourProbe[] = [];
		for (const spec of options.probes) {
			const colorFaces: string[] = [];
			const depthFaces: string[] = [];
			// First warm up all 6 directions so streaming finishes before locking exposure
			for (const face of FACES) {
				// oxlint-disable-next-line eslint/no-await-in-loop -- sequential GPU capture
				await cdp.evalString(`(async () => {
					const v = window.viewer;
					v.setOptions({
						continuous: true,
						maxTexels: 0,
						renderScale: 1,
						antialiasing: false,
						vignette: false,
						autoExposure: false,
						exposure: 0,
						animate: false,
						sky: true,
						water: true,
						debugView: 'lit',
					});
					v.camera.fovY = Math.PI / 2;
					v.camera.position = ${JSON.stringify(spec.position)};
					v.camera.yaw = ${face.yaw};
					v.camera.pitch = ${face.pitch};
					await new Promise((resolve, reject) => {
						const s0 = performance.now();
						let idle = 0;
						function tick() {
							const s = v.stats;
							if (s.draws > 0 && !v.controls.flying && v.scene.stream.idle && !s.queued && !s.requestsInFlight && !s.decoding && !s.uploading) idle++;
							else idle = 0;
							if (idle >= 6) return resolve();
							if (performance.now() - s0 > 45000) return reject(new Error('settle timeout'));
							requestAnimationFrame(tick);
						}
						tick();
					});
				})()`);
				// oxlint-disable-next-line eslint/no-await-in-loop -- sequential GPU capture
				const shot = await cdp.screenshotPng();
				const cPath = join(scratch, `${spec.id}_${face.id}_color.png`);
				// oxlint-disable-next-line eslint/no-await-in-loop -- sequential file write
				await writeFile(cPath, shot);
				colorFaces.push(cPath);

				// Capture matching metric inverse-depth face (sky off -> pure black background = far)
				// oxlint-disable-next-line eslint/no-await-in-loop -- sequential GPU capture
				await cdp.evalString(`(async () => {
					const v = window.viewer;
					v.setOptions({
						continuous: true,
						sky: false,
						water: false,
						debugView: 'depth',
					});
					await new Promise((resolve) => {
						let n = 0;
						function tick() { if (++n >= 4) resolve(); else requestAnimationFrame(tick); }
						tick();
					});
				})()`);
				// oxlint-disable-next-line eslint/no-await-in-loop -- sequential GPU capture
				const dShot = await cdp.screenshotPng();
				const dPath = join(scratch, `${spec.id}_${face.id}_depth.png`);
				// oxlint-disable-next-line eslint/no-await-in-loop -- sequential file write
				await writeFile(dPath, dShot);
				depthFaces.push(dPath);
			}

			const colorRel = `${TOUR_DIR}/probes/${spec.id}.avif`;
			const depthRel = `${TOUR_DIR}/probes/${spec.id}.depth.avif`;
			const colorOut = join(pkgDir, colorRel);
			const depthOut = join(pkgDir, depthRel);
			stitchAndEncodeAvif(colorFaces, colorOut, options.colorCrf, false);
			stitchAndEncodeAvif(depthFaces, depthOut, options.depthCrf, true);

			// oxlint-disable-next-line eslint/no-await-in-loop -- sequential stats read
			const colorSize = (await readFile(colorOut)).byteLength;
			// oxlint-disable-next-line eslint/no-await-in-loop -- sequential stats read
			const depthSize = (await readFile(depthOut)).byteLength;
			console.log(
				`baked probe ${spec.id} (${spec.name}): color=${(colorSize / 1024).toFixed(1)} KB, depth=${(depthSize / 1024).toFixed(1)} KB, total=${((colorSize + depthSize) / 1024).toFixed(1)} KB`,
			);

			builtProbes.push({
				id: spec.id,
				name: spec.name,
				position: spec.position,
				yaw: spec.yaw,
				pitch: spec.pitch,
				parallaxRadius: spec.parallaxRadius,
				faceSize: options.faceSize,
				color: colorRel,
				depth: depthRel,
				depthNear: 1,
				depthFar: 2000,
			});
		}

		ws.close();
		const manifest = parseTourManifest({
			version: TOUR_VERSION,
			start: builtProbes[0].id,
			level: options.level,
			probes: builtProbes,
		});
		await writeFile(join(pkgDir, TOUR_MANIFEST), JSON.stringify(manifest, null, '\t') + '\n');
		return manifest;
	} finally {
		child.kill();
		await new Promise((r) => setTimeout(r, 400));
		await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	}
};

/**
 * derives default panoramic tour probes for any scene/level from its {@link PackageManifest}:
 * a ground spawn viewpoint from `playerInitPos`, an aerial overview from `contentBounds` (or `tree`),
 * and up to two distinct named landmarks (`places`) or flanking overviews on large outdoor levels.
 *
 * @param manifest decoded package manifest
 * @param requestedLevel optional level id to target; defaults to the first level with instances
 * @returns resolved level id (or `null` for levelless scenes) and ordered probe specs
 */
export const deriveTourProbes = (
	manifest: Pick<PackageManifest, 'levels' | 'places' | 'tree' | 'scene'>,
	requestedLevel?: string | null,
): { level: string | null; probes: TourProbeSpec[] } => {
	const level =
		(requestedLevel ? manifest.levels.find((l) => l.id === requestedLevel) : undefined) ??
		manifest.levels.find((l) => l.instances > 0) ??
		manifest.levels[0] ??
		null;
	const probes: TourProbeSpec[] = [];

	if (level !== null) {
		const [px, py, pz] = level.playerInitPos;
		if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz) && (px !== 0 || py !== 0 || pz !== 0)) {
			probes.push({
				id: 'spawn',
				name: level.name ? `${level.name} · 出生点` : '出生点',
				position: [px, py + 2.2, pz],
				yaw: 0,
				pitch: 0.08,
				parallaxRadius: 1.5,
			});
		}
	}

	const bounds = level?.contentBounds ?? null;
	const minX = bounds ? bounds.min[0] : manifest.tree.origin[0];
	const maxX = bounds ? bounds.max[0] : manifest.tree.origin[0] + manifest.tree.rootSize;
	const minY = bounds ? bounds.min[1] : 0;
	const maxY = bounds ? bounds.max[1] : 80;
	const minZ = bounds ? bounds.min[2] : manifest.tree.origin[1];
	const maxZ = bounds ? bounds.max[2] : manifest.tree.origin[1] + manifest.tree.rootSize;
	const cx = (minX + maxX) * 0.5;
	const cz = (minZ + maxZ) * 0.5;
	const span = Math.max(maxX - minX, maxZ - minZ, 32);
	const overviewY = Math.max(maxY + 24, minY + Math.min(180, Math.max(32, span * 0.16)));
	const aerialRadius = Math.min(35, Math.max(3, span * 0.035));

	probes.push({
		id: 'overview',
		name: level?.name ? `${level.name} · 全景俯瞰` : `${manifest.scene.name ?? manifest.scene.id} · 全景俯瞰`,
		position: [cx, overviewY, cz - span * 0.22],
		yaw: 0,
		pitch: -0.62,
		parallaxRadius: aerialRadius,
	});

	if (span >= 256) {
		const levelPlaces = (manifest.places ?? []).filter((p) => level === null || p.level === level.id);
		const usedIds = new Set(probes.map((p) => p.id));
		const farEnough = (pos: Vec3): boolean =>
			probes.every((other) => Math.hypot(pos[0] - other.position[0], pos[2] - other.position[2]) >= 64);

		for (const place of levelPlaces) {
			if (probes.length >= 4) {
				break;
			}
			const pos: Vec3 = [place.position[0], place.position[1] + Math.max(6, Math.min(40, place.radius * 0.3)), place.position[2]];
			if (!farEnough(pos)) {
				continue;
			}
			const slug =
				place.name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, '-')
					.replace(/^-|-$/g, '') || `place-${probes.length}`;
			if (usedIds.has(slug)) {
				continue;
			}
			usedIds.add(slug);
			probes.push({
				id: slug,
				name: place.name,
				position: pos,
				yaw: 0,
				pitch: -0.18,
				parallaxRadius: Math.min(12, Math.max(2, place.radius * 0.15)),
			});
		}

		if (probes.length < 4) {
			probes.push({
				id: 'west',
				name: '西侧俯瞰',
				position: [cx - span * 0.24, overviewY, cz],
				yaw: 0.45,
				pitch: -0.62,
				parallaxRadius: aerialRadius,
			});
		}
		if (probes.length < 4) {
			probes.push({
				id: 'east',
				name: '东侧俯瞰',
				position: [cx + span * 0.24, overviewY, cz],
				yaw: -0.45,
				pitch: -0.62,
				parallaxRadius: aerialRadius,
			});
		}
	}

	return { level: level?.id ?? null, probes };
};

const readPackageManifest = async (packageDir: string): Promise<PackageManifest> => {
	const corePath = join(resolvePath(packageDir), CORE_ARCHIVE);
	await using fh = await open(corePath, 'r');
	const prelude = Buffer.alloc(16);
	await fh.read(prelude, 0, 16, 0);
	const hdrLen = prelude.readUInt32LE(8);
	const hdrBuf = Buffer.alloc(hdrLen);
	await fh.read(hdrBuf, 0, hdrLen, 16);
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted czar header
	const header = JSON.parse(hdrBuf.toString('utf8')) as { files: { path: string; offset: number; size: number }[] };
	const dataOffset = Math.ceil((16 + hdrLen) / 16) * 16;
	const entry = header.files.find((f) => f.path === CORE_PATHS.manifest);
	if (entry === undefined) {
		throw new Error(`manifest missing from ${corePath}`);
	}
	const zst = Buffer.alloc(entry.size);
	await fh.read(zst, 0, entry.size, dataOffset + entry.offset);
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- trusted package manifest
	return JSON.parse(Buffer.from(zstdDecompressSync(zst)).toString('utf8')) as PackageManifest;
};

// CLI entry: `node packages/world-packer/src/bake-tour.ts <packageDir> <viewerUrl> <packageName> [level] [--probes <file.json>]`
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
	const args = process.argv.slice(2);
	const probesFlag = args.indexOf('--probes');
	let probesFile: string | null = null;
	if (probesFlag !== -1) {
		probesFile = args[probesFlag + 1] ?? null;
		args.splice(probesFlag, 2);
	}
	const [packageDir, viewerUrl, packageName, levelArg] = args;
	if (!packageDir || !viewerUrl || !packageName) {
		console.error(
			'usage: node bake-tour.ts <packageDir> <viewerUrl> <packageName> [level] [--probes <probes.json>]',
		);
		process.exit(1);
	}
	const manifest = await readPackageManifest(packageDir);
	const derived = deriveTourProbes(manifest, levelArg ?? null);
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- user-provided TourProbeSpec[] JSON
	const probes = probesFile !== null ? (JSON.parse(await readFile(probesFile, 'utf8')) as TourProbeSpec[]) : derived.probes;
	await bakeTour({
		packageDir,
		viewerUrl,
		packageName,
		level: levelArg ?? derived.level,
		faceSize: 1024,
		colorCrf: 30,
		depthCrf: 26,
		probes,
	});
}
