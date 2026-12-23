type Point = readonly [number, number];
interface Shape {
  left: number; top: number; right: number; bottom: number;
  // Negative inside, positive outside. Atlas outlines already include some padding.
  distance(x: number, y: number): number;
}

export function circle(x: number, y: number, radius: number): Shape {
  return { left: x - radius, top: y - radius, right: x + radius, bottom: y + radius,
    distance: (px, py) => Math.hypot(px - x, py - y) - radius };
}

export function ellipse(x: number, y: number, rx: number, ry: number, degrees = 0): Shape {
  const cos = Math.cos(degrees * Math.PI / 180), sin = Math.sin(degrees * Math.PI / 180);
  const w = Math.hypot(rx * cos, ry * sin), h = Math.hypot(rx * sin, ry * cos);
  return { left: x - w, top: y - h, right: x + w, bottom: y + h,
    distance(px, py) {
      const dx = px - x, dy = py - y;
      const u = (dx * cos + dy * sin) / rx, v = (dy * cos - dx * sin) / ry;
      const length = Math.hypot(u, v);
      // The normalized gradient gives the distance near the boundary, where padding matters.
      return length ? (length - 1) * length / Math.hypot(u / rx, v / ry) : -Math.min(rx, ry);
    } };
}

export function polygon(vertices: readonly Point[], corner = 0): Shape {
  const toward = (a: Point, b: Point): Point => {
    const step = Math.min(0.5, corner / Math.hypot(b[0] - a[0], b[1] - a[1]));
    return [a[0] + (b[0] - a[0]) * step, a[1] + (b[1] - a[1]) * step];
  };
  // Four steps per small quadratic corner keep the atlas outline within a fraction
  // of a CSS pixel and avoid Canvas paths or raster reads on pointer events.
  const points = corner ? vertices.flatMap((vertex, i) => {
    const a = toward(vertex, vertices[(i + vertices.length - 1) % vertices.length]);
    const b = toward(vertex, vertices[(i + 1) % vertices.length]);
    return [0, 0.25, 0.5, 0.75, 1].map((t): Point => {
      const s = 1 - t;
      return [s * s * a[0] + 2 * s * t * vertex[0] + t * t * b[0],
        s * s * a[1] + 2 * s * t * vertex[1] + t * t * b[1]];
    });
  }) : vertices;
  const edges = points.map(([x, y], i) => {
    const [u, v] = points[(i + 1) % points.length];
    const dx = u - x, dy = v - y;
    return { x, y, dx, dy, inverse: 1 / (dx * dx + dy * dy) };
  }).filter(edge => Number.isFinite(edge.inverse));
  const x = points.map(point => point[0]), y = points.map(point => point[1]);
  return { left: Math.min(...x), top: Math.min(...y), right: Math.max(...x), bottom: Math.max(...y),
    distance(px, py) {
      let inside = false, nearest = Infinity;
      for (const { x, y, dx, dy, inverse } of edges) {
        const u = px - x, v = py - y;
        if ((y > py) !== (y + dy > py) && u < dx * v / dy) inside = !inside;
        const t = Math.max(0, Math.min(1, (u * dx + v * dy) * inverse));
        const sx = u - t * dx, sy = v - t * dy;
        nearest = Math.min(nearest, sx * sx + sy * sy);
      }
      return (inside ? -1 : 1) * Math.sqrt(nearest);
    } };
}

export function roundedRectDistance(px: number, py: number, x: number, y: number, width: number, height: number, radius: number): number {
  const dx = Math.abs(px - x - width / 2) - width / 2 + radius;
  const dy = Math.abs(py - y - height / 2) - height / 2 + radius;
  return Math.hypot(Math.max(0, dx), Math.max(0, dy)) + Math.min(0, Math.max(dx, dy)) - radius;
}

export function roundedRect(x: number, y: number, width: number, height: number, radius: number): Shape {
  return { left: x, top: y, right: x + width, bottom: y + height,
    distance: (px, py) => roundedRectDistance(px, py, x, y, width, height, radius) };
}

export function distance(shape: Shape, x: number, y: number, tolerance: number): number {
  if (x < shape.left - tolerance || x > shape.right + tolerance || y < shape.top - tolerance || y > shape.bottom + tolerance)
    return Infinity;
  return shape.distance(x, y);
}
