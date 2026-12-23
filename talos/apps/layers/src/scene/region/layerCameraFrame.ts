export const heightScale = 1.6;

// This interval is clear of both the lower tower and Zenith's authored floor volume.
const towerGap = { start: 300, end: 2140, displayHeight: 100, cameraFrameVersion: 1 } as const;

export function elevationGap(level: string) {
    return level === 'indie_dg007' ? towerGap : undefined;
}
