import type { Viewer } from '../viewer/viewer.ts';

import { useViewerState, useViewerStats } from './use-viewer.ts';

const degrees = (radians: number): string => `${Math.round((radians * 180) / Math.PI)}°`;

/** the camera's Unity-space position, heading, speed and lens settings, plus the controls */
export const CameraReadout = ({ viewer }: { viewer: Viewer }) => {
	useViewerStats(viewer);
	useViewerState(viewer);
	const { position, yaw, pitch, speed } = viewer.stats.camera;
	const [x, y, z] = position.map((v) => v.toFixed(1));
	return (
		<section className="panel camera" aria-label="camera">
			<p>
				<span className="muted">坐标</span> X {x} Y {y} Z {z} <span className="muted">Yaw</span>{' '}
				{degrees(yaw)} <span className="muted">Pitch</span> {degrees(pitch)}{' '}
				<span className="muted">Speed</span> {speed.toFixed(0)} m/s <span className="muted">Lens</span>{' '}
				{viewer.camera.focalLength.toFixed(0)} mm <span className="muted">Aperture</span> f/
				{viewer.options.aperture.toFixed(1)}
				{!viewer.options.depthOfField && <span className="muted"> DoF Off</span>}
			</p>
			<p className="muted small">
				Click to Look / WASD Move / <span aria-label="Space" role="img">␣</span> Up / Shift Down / Right Mouse Boost /
				Tab Slow / Wheel Zoom / Ctrl+Wheel Speed / Esc Release
			</p>
		</section>
	);
};
