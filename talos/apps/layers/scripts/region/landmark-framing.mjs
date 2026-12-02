import { framingNormals, regionCameraAxes } from '../../src/scene/region/regionComposition.ts';

// Keep only vertices supporting the default view silhouette. Include triangle
// intersections with the terrain clip plane so buried model geometry cannot
// push the view away from the playable surface.
export function landmarkFitPoints(level, landmark, lowestY, heightScale) {
    const { right, down } = regionCameraAxes(level);
    const extrema = framingNormals.map(() => ({ value: -Infinity, point: undefined }));
    const add = (x, y, z) => {
        const horizontal = right.x * x + right.y * (y * heightScale) - right.z * z;
        const vertical = down.x * x + down.y * (y * heightScale) - down.z * z;
        for (let i = 0; i < framingNormals.length; i++) {
            const normal = framingNormals[i];
            const value = horizontal * normal.x + vertical * normal.y;
            if (value > extrema[i].value) extrema[i] = { value, point: [x, y, z] };
        }
    };
    for (const { positions, indices, pivot = [0, 0, 0], axis } of [landmark, ...landmark.rotors]) {
        const scale = axis && (axis[0] || axis[2]) ? 1 / heightScale : 1;
        const vertex = (index) => [
            positions[index * 3] + pivot[0],
            positions[index * 3 + 1] * scale + pivot[1],
            positions[index * 3 + 2] + pivot[2],
        ];
        const visited = new Uint8Array(positions.length / 3);
        for (let i = 0; i < indices.length; i += 3) {
            const triangle = [indices[i], indices[i + 1], indices[i + 2]];
            for (let j = 0; j < 3; j++) {
                const index = triangle[j];
                const a = vertex(index);
                if (a[1] >= lowestY && !visited[index]) {
                    add(...a);
                    visited[index] = 1;
                }
                const b = vertex(triangle[(j + 1) % 3]);
                if ((a[1] < lowestY) === (b[1] < lowestY)) continue;
                const t = (lowestY - a[1]) / (b[1] - a[1]);
                add(a[0] + (b[0] - a[0]) * t, lowestY, a[2] + (b[2] - a[2]) * t);
            }
        }
    }
    return [...new Map(extrema.flatMap(({ point }) => point ? [[point.join(','), point]] : [])).values()];
}
