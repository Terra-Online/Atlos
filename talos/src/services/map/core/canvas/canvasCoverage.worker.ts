import { buildCoverage, type CoverageInput } from './canvasCoverage';

let scene: CoverageInput;
self.onmessage = ({ data }: MessageEvent<{ scene?: CoverageInput; scale: number }>) => {
  if (data.scene) scene = data.scene;
  const band = buildCoverage(scene, data.scale);
  self.postMessage(band, { transfer: [band.cuts.buffer] });
};
