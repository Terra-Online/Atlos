/**
 * lazy-loaded entry for the full WebGPU 3D viewer. kept separate from `main.tsx` so Vite splits React,
 * TypeGPU, and the 3D shader stack out of the initial panoramic tour bundle.
 *
 * @module
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App, type AppProps } from './app.tsx';
import './app.css';

/**
 * mounts the full React + WebGPU 3D viewer into `root`.
 *
 * @param root mount element (`#root`)
 * @param props optional handoff pose and tour-return callback
 * @returns cleanup function that unmounts the React tree
 */
export const mount3d = (root: HTMLElement, props: AppProps): (() => void) => {
	const reactRoot = createRoot(root);
	reactRoot.render(
		<StrictMode>
			<App {...props} />
		</StrictMode>,
	);
	return () => {
		reactRoot.unmount();
	};
};
