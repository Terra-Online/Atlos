import type { Vec3 } from '@endfield/noclip-format/values';

import type { DepthSample } from '../render/meshes/depth-pyramid.ts';
import type { MipSteps } from '../render/textures/mip-feedback.ts';
import { Camera, type Plane } from '../scene/camera.ts';
import type { ShadowLayerVolumes } from '../scene/shadow-volumes.ts';

// A newly opened view must get a chance to draw its nearby occluders before
// far HLOD meshes compete with them. Never wait for an unavailable readback.
const FIRST_SAMPLE_MS = 350;
const MAX_AGE_MS = 300;
const SKY_CONFIRM_MS = 140;
const SKY_FILL_MS = 650;
const FOREGROUND_MS = 1500;
// slower camera adjustments keep the full detail of a stationary inspection.
const CRUISE_METRES_PER_MS = 0.005;
const CRUISE_HOLD_MS = 140;
const MIP_REVIEW_MS = 1000;
const RECEIVER_COLS = 6;
const RECEIVER_ROWS = 4;
const MAX_FEEDBACK_MOTION = 6;

export const isOutdoor = (id?: string): boolean => id === 'map01' || id === 'map02';

/**
 * Conservative screen coverage for scheduling missing content. Upload
 * placeholders can write depth, so a camera-visible resident surface must
 * keep drawing. Only offscreen casters use the expanded receiver envelope.
 */
export class StreamVisibility {
	readonly #ship: boolean;
	readonly outdoor: boolean;
	readonly wuling: boolean;
	/** Last fast pan, in the same clock as the mip feedback. */
	lastPan = -Infinity;
	/** Narrowing the lens invalidates the old mip footprint without a camera move. */
	lastZoom = -Infinity;
	#fovY = 0;
	#rayWindow: { centre: Vec3; radius: number; padding: number; open: boolean } | null = null;
	/** Longest possible visible distance from the current eye, in metres. */
	horizon = Infinity;
	/** True while the first foreground requests are still finding the scene. */
	pending = false;
	/** Whether the camera is travelling fast enough to pass short-lived detail. */
	cruising = false;
	/** A single uncovered pixel during a camera cut should not start every full-size skydome. */
	skyVisible = true;
	/** A turn invalidated the last test of the skydome against uncovered pixels. */
	skyDiscPending = false;
	#firstSky = -1;
	#firstSurface = Infinity;
	#lastSky = -Infinity;
	#sample: DepthSample | null = null;
	#receivedAt = -Infinity;
	#lastValid = -Infinity;
	#start = -1;
	#settled = false;
	#foregroundTimeout: number;

	/** Stop deferring detail when a fast link and the decoders have cleared the first wave. */
	refineEarly(drained: boolean): void {
		this.#foregroundTimeout = Math.min(this.#foregroundTimeout, drained ? 400 : 680);
	}
	#farthest = Infinity;
	#firstOpening = 0;
	#motion = 0;
	#padding = 0;
	#scaleX = 1;
	#scaleY = 1;
	#receiverBounds = new Float64Array(10 * RECEIVER_COLS * RECEIVER_ROWS);
	#receiverDepth = new Float32Array(0);
	#lightAxes = new Float64Array(9);
	#hasReceivers = false;
	#revision = -1;
	#depthAfter = -Infinity;
	#pose = new Float64Array(6);
	#poseTime = -Infinity;
	readonly #future = new Camera();
	readonly #planes: Plane[] = [];
	#predict = false;
	readonly #postponed = new Map<number, number>();
	#cruiseUntil = -Infinity;
	#changedAt = -Infinity;
	#reviewing = false;
	#sampling = false;

	constructor(scene?: string, foregroundTimeout = 3000) {
		this.#foregroundTimeout = foregroundTimeout;
		this.#ship = scene === 'base01_lv001';
		this.outdoor = isOutdoor(scene);
		this.wuling = scene === 'map02' || scene === 'indie_dg005' || scene === 'indie_dg007' || scene === 'indie_dg016';
	}

	/** Outdoor turns expose many short-lived materials, including ones seen at an earlier stop. */
	get flyby(): boolean {
		return this.outdoor && this.cruising;
	}

	/**
	 * Dijiang's adjacent cabins can be within the ordinary prefetch radius.
	 * Only shorten it when every screen cell ends closer than that radius.
	 * The selector still retains potential casters and every resident draw.
	 */
	get nearPrefetch(): number {
		return this.#ship && !this.pending && !this.cruising && !this.#reviewing ? Math.min(16, this.horizon) : 16;
	}

	/** A stationary camera also needs a traversal when a deferred choice matures. */
	get awaitingFeedback(): boolean {
		return this.#reviewing || this.#sampling || this.pending || this.flyby || (this.#firstSky >= 0 && !this.skyVisible);
	}

	/**
	 * A resize or a visibility option can expose a resident mesh without
	 * changing the camera or streaming any geometry.
	 * @param now discard depth captured before this instant when geometry or the viewport changed
	 */
	invalidate(now?: number): void {
		this.#revision = -1;
		if (now === undefined) {
			return;
		}
		this.#depthAfter = now;
		this.#sample = null;
		this.#hasReceivers = false;
	}

	/**
	 * keep traversing as the existing settle frames cover the remaining pixel offsets.
	 *
	 * @param mips the active feedback source, or null when disabled
	 * @param now monotonic traversal time, ms
	 * @returns whether an unreported opaque material can wait for an actual sample
	 */
	reviewMips(mips: Pick<MipSteps, 'coverage'> | null, now: number): boolean {
		const coverage = mips?.coverage(this.#changedAt, now);
		this.#sampling = coverage === 'pending' && now - this.#changedAt < MIP_REVIEW_MS;
		return coverage === 'complete' || this.#sampling;
	}

	/**
	 * @param camera current pose
	 * @param depth latest minimum-depth pyramid, null before the first read or undefined when disabled
	 * @param busy whether earlier content is still streaming
	 * @param now monotonic frame time
	 * @param shadows light-space basis and fitted layer spheres when directional shadows are enabled
	 * @param revision content revision when using asynchronous feedback
	 * @param aspect output aspect for predicting the overlap of consecutive views
	 * @param textured whether a previous draw had any textured geometry
	 */
	update(
		camera: Camera,
		depth: DepthSample | null | undefined,
		busy: boolean,
		now: number,
		shadows?: ShadowLayerVolumes,
		revision?: number,
		aspect?: number,
		textured = true,
	): void {
		if (camera.fovY !== this.#fovY) {
			this.lastZoom = camera.fovY < this.#fovY && camera.detailZoom > 1 ? now : -Infinity;
			this.#fovY = camera.fovY;
		}
		this.#predict = false;
		this.horizon = Infinity;
		this.#sampling = false;
		// After the last move or upload the next feedback can be for an entirely
		// new surface. Give that readback time to arrive even on a now-still view.
		if (revision !== undefined) {
			const pose = this.#pose;
			const eye = camera.position;
			const moved = pose[0] !== eye[0] || pose[1] !== eye[1] || pose[2] !== eye[2];
			const turning = pose[3] !== camera.yaw || pose[4] !== camera.pitch;
			if (moved || turning) {
				const distance = Math.hypot(eye[0] - pose[0], eye[1] - pose[1], eye[2] - pose[2]);
				// Viewer advances the controls by at most 100 ms per tick. A
				// late tick still represents travel, not a pause for inspection.
				const dt = Math.min(now - this.#poseTime, 100);
				// A fast pan can expose a whole new view even at a fixed eye.
				// Measure angular displacement on the sphere, including yaw wrap.
				const sweep = turning ? Math.hypot(
					2 * Math.sin((camera.yaw - pose[3]) / 2) * Math.cos(camera.pitch),
					camera.pitch - pose[4],
				) : 0;
				const pan = sweep > Math.max(0.01, camera.fovY * dt / 1000);
				if (Number.isFinite(this.#poseTime) && (distance > Math.max(0.02, dt * CRUISE_METRES_PER_MS) || pan)) {
					if (pan) this.lastPan = now;
					if (aspect && this.outdoor && dt >= 5 && now - this.#poseTime <= 100 &&
						distance < 12 && sweep < 0.7 && pose[5] === camera.fovY) {
						// Look ahead by one network round trip plus decode. Bound both
						// extrapolations, and never treat a camera cut as a velocity.
						const advance = Math.min(220 / dt, 20 / Math.max(0.01, distance), 0.85 / Math.max(0.01, sweep));
						const next = this.#future;
						const yaw = camera.yaw - pose[3];
						next.fovY = camera.fovY;
						next.yaw = camera.yaw + Math.atan2(Math.sin(yaw), Math.cos(yaw)) * advance;
						next.pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, camera.pitch + (camera.pitch - pose[4]) * advance));
						const shift = next.position;
						for (let i = 0; i < 3; i++) shift[i] = (eye[i] - pose[i]) * advance;
						next.frustumPlanes(aspect, this.#planes);
						this.#predict = true;
					}
					// A short pause between Wuling turns must not start a burst of
					// 2K refinements while the motion raster is still in use.
					const hold = this.outdoor ? (this.wuling ? 750 : 450) : CRUISE_HOLD_MS;
					this.#cruiseUntil = now + hold;
				}
			}
			this.#poseTime = now;
			if (
				revision !== this.#revision ||
				moved ||
				turning ||
				pose[5] !== camera.fovY
			) {
				this.#revision = revision;
				pose.set(eye);
				pose[3] = camera.yaw;
				pose[4] = camera.pitch;
				pose[5] = camera.fovY;
				// outlive both the cruise hold and stale GPU bucket counts (250 ms).
				this.#changedAt = now;
			}
		}
		if (!this.#predict && this.#postponed.size > 0) this.#postponed.clear();
		this.cruising = now < this.#cruiseUntil;
		if (this.cruising) this.lastZoom = -Infinity;
		this.#reviewing = now - this.#changedAt < MAX_AGE_MS;
		if (this.#start < 0) {
			this.#start = now;
		}
		// A fast pan can invalidate several readbacks in a row. Give a new
		// planet a chance to pass the disc test before starting its whole 4K
		// texture. A missing or disabled depth source must still make progress.
		this.skyDiscPending = this.flyby && depth !== undefined &&
			now - this.#lastValid < MAX_AGE_MS + SKY_CONFIRM_MS;
		const age = now - this.#start;
		// The network can take longer to deliver the first cabin wall than
		// the entire sky confirmation window. Start that grace period on
		// actual geometry, without stalling the rest of the stream.
		if (textured && this.#firstSurface === Infinity) this.#firstSurface = now;
		const cabinLoading = this.#ship && busy && !this.cruising && !this.#settled &&
			this.#lastSky === -Infinity && depth !== undefined && now - this.#firstSurface < FOREGROUND_MS;
		const waiting = !this.#settled && (age < FIRST_SAMPLE_MS || (busy && age < FOREGROUND_MS));
		if (!depth || depth.time < this.#depthAfter || now - depth.time > MAX_AGE_MS) {
			this.#sample = null;
			this.pending = depth !== undefined && waiting;
			this.#firstSky = -1;
			this.skyVisible =
				!cabinLoading && !this.pending && (depth === undefined || now - this.#lastValid > SKY_CONFIRM_MS || this.skyVisible);
			return;
		}
		const matrix = depth.matrix;
		const forward = camera.forward();
		const facing = forward[0] * matrix[3] + forward[1] * matrix[7] + forward[2] * matrix[11];
		const motion = Math.hypot(
			camera.position[0] - depth.eye[0],
			camera.position[1] - depth.eye[1],
			camera.position[2] - depth.eye[2],
		);
		const scaleY = Math.hypot(matrix[1], matrix[5], matrix[9]);
		const tangent = Math.tan(camera.fovY / 2);
		// a zoom can reveal objects outside the old depth footprint without
		// changing either the eye or the forward vector.
		if (motion > MAX_FEEDBACK_MOTION || facing < 0.9998 || Math.abs(scaleY * tangent - 1) > 0.001) {
			this.#sample = null;
			this.pending = false;
			this.#firstSky = -1;
			// A turn makes occlusion inconclusive, but very short gaps should
			// not immediately fetch the sky when turning inside a building.
			if (!cabinLoading && now - this.#lastValid > SKY_CONFIRM_MS) {
				this.skyVisible = true;
			}
			return;
		}
		this.skyDiscPending = false;
		this.#lastValid = now;
		this.#motion = motion;
		this.#padding = 2 + depth.sourceHeight * Math.sqrt(Math.max(0, 2 - 2 * facing));
		if (this.#sample !== depth) {
			this.#sample = depth;
			this.#rayWindow = null;
			this.#receivedAt = now;
			this.#scaleX = Math.hypot(matrix[0], matrix[4], matrix[8]);
			this.#scaleY = scaleY;
			this.#hasReceivers = false;
			let farthest = 1;
			const cells = depth.depth;
			for (let i = 0; i < cells.length; i++) {
				const z = cells[i];
				if (z < farthest) {
					farthest = z;
					if (z <= 0) {
						this.#firstOpening = i;
						break;
					}
				}
			}
			const aspect = depth.sourceWidth / depth.sourceHeight;
			this.#farthest =
				farthest > 0 ? (matrix[14] / farthest) * Math.hypot(1, tangent, tangent * aspect) : Infinity;
		}
		if (
			shadows &&
			(!this.#hasReceivers || shadows.axes.some((v, i) => Math.abs(v - this.#lightAxes[i]) > 0.001))
		) {
			this.#fitReceivers(depth, shadows);
		}
		this.horizon = this.#farthest + motion + 4;
		// A warm cache can empty the network queue before a new wall has
		// reached the depth and UV readbacks. Don't refine through that wall.
		if (!busy && !this.#reviewing && age > FIRST_SAMPLE_MS) {
			this.#settled = true;
		}
		this.pending = !this.#settled && age < this.#foregroundTimeout;
		if (Number.isFinite(this.horizon)) {
			this.#firstSky = -1;
		} else {
			if (this.#firstSky < 0) {
				this.#firstSky = depth.time;
			}
			// Traversals can reuse a depth readback for several frames. Count
			// actual sky coverage, with a fallback if the readback stops advancing.
			if (!cabinLoading && !this.pending && (depth.time - this.#firstSky >= SKY_CONFIRM_MS ||
				now - this.#receivedAt >= SKY_CONFIRM_MS)) {
				// A missing cabin roof can expose most of the frame. Outdoors
				// only suppress narrow gaps behind a still-loading wall. Never
				// hold up other detail, a moving view or a settled window.
				const filling = busy && !this.cruising && !this.#settled && this.#lastSky === -Infinity;
				const sinceForeground = age - this.#foregroundTimeout;
				if (!filling || (this.#ship
					? sinceForeground >= FOREGROUND_MS
					: !this.outdoor || sinceForeground >= SKY_FILL_MS || this.#openSky(depth.depth))) {
					this.#lastSky = now;
				}
			}
		}
		this.skyVisible = !this.pending && now - this.#lastSky < MAX_AGE_MS;
	}

	/** More than one percent of the depth cells see through to the sky. */
	#openSky(cells: Float32Array): boolean {
		const threshold = Math.floor(cells.length / 100);
		let count = 0;
		for (let i = this.#firstOpening; i < cells.length; i++) {
			if (cells[i] <= 0 && ++count > threshold) return true;
		}
		return false;
	}

	/**
	 * Only postpone a new, small projected mesh that will leave the frame
	 * before a response can arrive. A second instance inside the forecast
	 * can still request it immediately. A bad estimate costs at most 220 ms.
	 */
	departing(id: number, x: number, y: number, z: number, radius: number): boolean {
		if (!this.#predict || x * x + y * y + z * z <= (radius + 18) ** 2) return false;
		const shift = this.#future.position;
		x -= shift[0];
		y -= shift[1];
		z -= shift[2];
		for (let i = 0; i < this.#planes.length; i++) {
			const p = this.#planes[i];
			if (p[0] * x + p[1] * y + p[2] * z + p[3] < -radius - 1) {
				const since = this.#postponed.get(id);
				if (since !== undefined) return this.#poseTime - since < 220;
				this.#postponed.set(id, this.#poseTime);
				return true;
			}
		}
		return false;
	}

	/**
	 * Project the visible receivers into the sun's frame. For each depth cell, every receiver lies between the
	 * eye and the farthest corner of the cell at its minimum reverse-Z. Use four transverse intervals so one
	 * distant window doesn't expand the shadow request region to a sphere around the camera.
	 */
	#fitReceivers(sample: DepthSample, { axes, layers }: ShadowLayerVolumes): void {
		const { matrix: m, sourceWidth, sourceHeight, blockSize, width, height, depth } = sample;
		const right = 1 / (m[0] ** 2 + m[4] ** 2 + m[8] ** 2);
		const up = 1 / (m[1] ** 2 + m[5] ** 2 + m[9] ** 2);
		const bounds = this.#receiverBounds;
		this.#lightAxes.set(axes);
		// Include every possible transparent receiver in front of the opaque
		// sample, but never extend a sky ray beyond the actual shadow maps.
		let reach = 0;
		for (let i = 0; i < layers.length; i += 4) {
			reach = Math.max(reach, Math.hypot(layers[i], layers[i + 1], layers[i + 2]) + layers[i + 3]);
		}
		// Shadow reach is a radial distance, but reverse Z measures distance
		// along the view axis. Use the shortest ray in each cell as a safe
		// bound, then reuse its depth for all five light-space projections.
		if (this.#receiverDepth.length < depth.length) this.#receiverDepth = new Float32Array(depth.length);
		const limits = this.#receiverDepth;
		const pixelX = (2 * Math.sqrt(right)) / sourceWidth;
		const pixelY = (2 * Math.sqrt(up)) / sourceHeight;
		for (let row = 0, i = 0; row < height; row++) {
			const y = Math.max(0, Math.abs((row + 0.5) * blockSize - sourceHeight / 2) - blockSize / 2) * pixelY;
			for (let col = 0; col < width; col++, i++) {
				const x = Math.max(0, Math.abs((col + 0.5) * blockSize - sourceWidth / 2) - blockSize / 2) * pixelX;
				const limit = reach / Math.sqrt(1 + x * x + y * y);
				limits[i] = depth[i] > 0 ? Math.min(m[14] / depth[i], limit) : limit;
			}
		}
		const rows = Math.ceil(height / RECEIVER_ROWS);
		const cols = Math.ceil(width / RECEIVER_COLS);
		// Quantize the *screen* into small regions. Their independent light
		// footprints keep a skyline on the left from opening the entire right.
		bounds.fill(0);
		for (let axis = 0; axis < 5; axis++) {
			const first = axis === 1 ? 3 : axis === 4 ? 6 : 0;
			const sign = axis === 2 ? 1 : axis === 3 ? -1 : 0;
			const x = axes[first] + sign * axes[3];
			const y = axes[first + 1] + sign * axes[4];
			const z = axes[first + 2] + sign * axes[5];
			const forward = x * m[3] + y * m[7] + z * m[11];
			const dx = (x * m[0] + y * m[4] + z * m[8]) * right;
			const dy = (x * m[1] + y * m[5] + z * m[9]) * up;
			const stepX = (2 * dx * blockSize) / sourceWidth;
			const stepY = (-2 * dy * blockSize) / sourceHeight;
			// Last-row/column cells can absorb up to one extra block of pixels.
			const padding =
				Math.abs(stepX) * (0.5 + (sourceWidth % blockSize) / blockSize) +
				Math.abs(stepY) * (0.5 + (sourceHeight % blockSize) / blockSize);
			let start = forward - dx + dy + (stepX + stepY) / 2;
			let at = 0;
			for (let row = 0; row < height; row++, start += stepY) {
				let along = start;
				let base = Math.floor(row / rows) * RECEIVER_COLS * 10 + axis * 2;
				for (let col = 0; col < width; base += 10) {
					let lo = bounds[base];
					let hi = bounds[base + 1];
					const end = Math.min(col + cols, width);
					for (; col < end; col++, along += stepX) {
						const distance = limits[at++];
						lo = Math.min(lo, distance * (along - padding));
						hi = Math.max(hi, distance * (along + padding));
					}
					bounds[base] = lo;
					bounds[base + 1] = hi;
				}
			}
		}
		this.#hasReceivers = reach > 0;
	}

	/**
	 * @param x caster centre x, relative to the eye
	 * @param y caster centre y, relative to the eye
	 * @param z caster centre z, relative to the eye
	 * @param radius caster radius
	 * @returns whether its shadow could reach a visible receiver
	 */
	castsIntoView(x: number, y: number, z: number, radius: number): boolean {
		if (!this.#sample || !this.#hasReceivers) {
			return true;
		}
		const axes = this.#lightAxes;
		const u = x * axes[0] + y * axes[1] + z * axes[2];
		const v = x * axes[3] + y * axes[4] + z * axes[5];
		const w = x * axes[6] + y * axes[7] + z * axes[8];
		const extent = radius + this.#motion + 8;
		const diagonal = extent * Math.SQRT2;
		const b = this.#receiverBounds;
		for (let i = 0; i < b.length; i += 10) {
			if (
				u >= b[i] - extent &&
				u <= b[i + 1] + extent &&
				v >= b[i + 2] - extent &&
				v <= b[i + 3] + extent &&
				u + v >= b[i + 4] - diagonal &&
				u + v <= b[i + 5] + diagonal &&
				u - v >= b[i + 6] - diagonal &&
				u - v <= b[i + 7] + diagonal &&
				w <= b[i + 9] + extent
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Whether a ship window could show the ray planet's outermost shell.
	 * Reuse the existing depth feedback until the shell or camera cone changes.
	 * Never use this result to hide an integrated texture.
	 */
	skySphere(centre: Vec3, radius: number): boolean {
		const sample = this.#sample;
		if (!this.#ship || !sample) return true;
		if (Number.isFinite(this.#farthest)) return false;
		const cached = this.#rayWindow;
		if (
			cached && cached.centre === centre && cached.radius === radius &&
			(cached.open || cached.padding >= this.#padding)
		) {
			return cached.open;
		}
		const x = centre[0] - sample.eye[0];
		const y = centre[1] - sample.eye[1];
		const z = centre[2] - sample.eye[2];
		const distance = Math.hypot(x, y, z);
		// Match rayInView's angular margin and cover any valid readback displacement.
		const extent = (radius + MAX_FEEDBACK_MOTION) / distance + 0.005;
		const open = extent >= 1 || this.skyDisc([x / distance, y / distance, z / distance], extent);
		this.#rayWindow = { centre, radius, padding: this.#padding, open };
		return open;
	}

	/**
	 * a patch of sky through a window need not include an entire planet.
	 *
	 * @param direction unit direction of the planet's centre
	 * @param radius sine of its angular radius including any ring and atmosphere
	 * @returns whether any uncovered depth block can overlap that cone
	 */
	skyDisc(direction: Vec3, radius: number): boolean {
		const sample = this.#sample;
		if (!sample || radius >= 1 || radius <= 0) {
			return true;
		}
		if (Number.isFinite(this.#farthest)) {
			return false;
		}
		const { matrix: m, depth, width, sourceWidth, sourceHeight, blockSize } = sample;
		const [x, y, z] = direction;
		const right = (x * m[0] + y * m[4] + z * m[8]) / this.#scaleX;
		const up = (x * m[1] + y * m[5] + z * m[9]) / this.#scaleY;
		const forward = x * m[3] + y * m[7] + z * m[11];
		// Cover jitter, motion and the wider last block of an odd-sized pyramid.
		const pad = (2 * Math.SQRT2 * (1.5 * blockSize + this.#padding)) / (sourceHeight * this.#scaleY);
		const cosine = Math.cos(Math.min(Math.PI, Math.asin(radius) + pad));
		const dx = (2 * blockSize) / (sourceWidth * this.#scaleX);
		const dy = (2 * blockSize) / (sourceHeight * this.#scaleY);
		// The horizon reduction already proved the prefix fully covered.
		for (let i = this.#firstOpening; i < depth.length; i++) {
			if (depth[i] > 0) {
				continue;
			}
			const u = ((i % width) + 0.5) * dx - 1 / this.#scaleX;
			const v = 1 / this.#scaleY - (Math.floor(i / width) + 0.5) * dy;
			if (forward + u * right + v * up >= cosine * Math.sqrt(1 + u * u + v * v)) {
				return true;
			}
		}
		return false;
	}

	/** Defer missing secondary detail while nearby opaque surfaces are still loading. */
	deferBox(min: readonly number[], max: readonly number[], eye: readonly number[]): boolean {
		const limit = this.pending ? Math.min(this.horizon, 32) : this.horizon;
		if (Number.isFinite(limit)) {
			const dx = Math.max(min[0] - eye[0], 0, eye[0] - max[0]);
			const dy = Math.max(min[1] - eye[1], 0, eye[1] - max[1]);
			const dz = Math.max(min[2] - eye[2], 0, eye[2] - max[2]);
			if (dx * dx + dy * dy + dz * dz > limit * limit) {
				return true;
			}
		}
		return this.boundsHidden(min, max);
	}

	/**
	 * @param min world-space minimum
	 * @param max world-space maximum
	 * @returns whether nearer depth covers the whole visible portion of the box
	 */
	boundsHidden(min: readonly number[], max: readonly number[]): boolean {
		return this.#hidden(
			(min[0] + max[0]) / 2,
			(min[1] + max[1]) / 2,
			(min[2] + max[2]) / 2,
			(max[0] - min[0]) / 2,
			(max[1] - min[1]) / 2,
			(max[2] - min[2]) / 2,
		);
	}

	/**
	 * @param x world-space centre x
	 * @param y world-space centre y
	 * @param z world-space centre z
	 * @param radius bounding radius
	 * @returns whether nearer depth covers the sphere
	 */
	hidden(x: number, y: number, z: number, radius: number): boolean {
		return this.#hidden(x, y, z, radius, radius, radius, true);
	}

	#hidden(x: number, y: number, z: number, hx: number, hy: number, hz: number, sphere = false): boolean {
		const sample = this.#sample;
		if (sample === null) {
			return false;
		}
		const { matrix: m, eye, width, height, blockSize, sourceWidth, sourceHeight, depth } = sample;
		x -= eye[0];
		y -= eye[1];
		z -= eye[2];
		const w = x * m[3] + y * m[7] + z * m[11];
		// The support of a sphere along a unit camera axis is exactly its
		// radius. Enclosing it in a world cube inflates distant HLOD clusters.
		const dw = sphere ? hx : Math.abs(m[3]) * hx + Math.abs(m[7]) * hy + Math.abs(m[11]) * hz;
		const near = w - dw;
		if (near <= 4 + 2 * this.#motion) {
			return false;
		}
		const far = w + dw;
		const cx = x * m[0] + y * m[4] + z * m[8];
		const cy = x * m[1] + y * m[5] + z * m[9];
		let u0: number, u1: number, v0: number, v1: number;
		if (sphere) {
			// Match the tangent slopes in instance-cull-shader.ts. Taking a
			// sphere's lateral and near extremes together lets sky outside
			// the silhouette of large HLODs defeat the occlusion test.
			const denominator = near * far;
			const dx = hx * Math.sqrt(cx * cx + this.#scaleX * this.#scaleX * denominator);
			const dy = hy * Math.sqrt(cy * cy + this.#scaleY * this.#scaleY * denominator);
			u0 = (cx * w - dx) / denominator;
			u1 = (cx * w + dx) / denominator;
			v0 = (cy * w - dy) / denominator;
			v1 = (cy * w + dy) / denominator;
		} else {
			const dx = Math.abs(m[0]) * hx + Math.abs(m[4]) * hy + Math.abs(m[8]) * hz;
			const dy = Math.abs(m[1]) * hx + Math.abs(m[5]) * hy + Math.abs(m[9]) * hz;
			u0 = (cx - dx) / (cx - dx < 0 ? near : far);
			u1 = (cx + dx) / (cx + dx > 0 ? near : far);
			v0 = (cy - dy) / (cy - dy < 0 ? near : far);
			v1 = (cy + dy) / (cy + dy > 0 ? near : far);
		}
		if (u1 < -1 || u0 > 1 || v1 < -1 || v0 > 1) {
			return false;
		}
		const pad = this.#padding + (this.#motion * sourceHeight) / near;
		const left = Math.max(0, Math.floor((((u0 + 1) * sourceWidth) / 2 - pad) / blockSize));
		const right = Math.min(width - 1, Math.floor((((u1 + 1) * sourceWidth) / 2 + pad) / blockSize));
		const top = Math.max(0, Math.floor((((1 - v1) * sourceHeight) / 2 - pad) / blockSize));
		const bottom = Math.min(height - 1, Math.floor((((1 - v0) * sourceHeight) / 2 + pad) / blockSize));
		const nearest = m[14] / (near - 2 * this.#motion - 1);
		for (let row = top; row <= bottom; row++) {
			for (let i = row * width + left; i <= row * width + right; i++) {
				if (!(depth[i] > nearest)) {
					return false;
				}
			}
		}
		return left <= right && top <= bottom;
	}
}
