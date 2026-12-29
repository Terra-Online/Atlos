struct Settings {
    projection: mat4x4f,
    origin: vec4f, // camera-relative, w = elapsed milliseconds
    viewport: vec4f, // output size, pixel ratio, near
    jitter: vec4f, // depth jitter in UV, animation enabled, pixels per metre at unit depth
    highlight: vec4f,
}
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var sceneDepth: texture_depth_2d;

struct Vertex {
    @builtin(position) position: vec4f,
    @location(0) local: vec2f,
    @location(1) @interpolate(flat) bounds: vec4f, // CSS length, arc start/depth, arc end/depth, reveal distance
    @location(2) @interpolate(flat) color: vec4f,
    @location(3) @interpolate(flat) style: vec4f, // radius, dash, gap, total arc length
    @location(4) @interpolate(flat) motion: vec4f, // mode, fill, CSS pixels per metre, running
    @location(5) @interpolate(flat) invDepth: vec2f,
}

@vertex fn vs(@builtin(vertex_index) index: u32, @location(0) start: vec4f, @location(1) end: vec4f,
    @location(2) color: vec4f, @location(3) style: vec4f, @location(4) timing: vec4f) -> Vertex {
    var out: Vertex;
    let view = settings.viewport;
    var a = settings.projection * vec4f(start.xyz + settings.origin.xyz, 1);
    var b = settings.projection * vec4f(end.xyz + settings.origin.xyz, 1);
    let elapsed = settings.origin.w;
    let run = settings.jitter.z > 0;
    let t = clamp((elapsed - timing.x) / max(1.0, timing.y), 0.0, 1.0);
    let reveal = select(1.0, 1.0 - pow(1.0 - t, 3.0), run && timing.y > 0);
    var firstArc = start.w;
    var lastArc = end.w;
    if (max(a.w, b.w) < view.w || firstArc > reveal * style.w) {
        out.position = vec4f(2, 2, 2, 1);
        return out;
    }
    // Clip in view space before expanding into a screen-space capsule.
    if (a.w < view.w) {
        let f = (view.w - a.w) / (b.w - a.w);
        a = mix(a, b, f);
        firstArc = mix(firstArc, lastArc, f);
    } else if (b.w < view.w) {
        let f = (view.w - b.w) / (a.w - b.w);
        b = mix(b, a, f);
        lastArc = mix(lastArc, firstArc, f);
    }
    let corners = array<vec2f, 6>(vec2f(-1,-1), vec2f(1,-1), vec2f(-1,1), vec2f(-1,1), vec2f(1,-1), vec2f(1,1));
    let corner = corners[index];
    let side = (corner.x + 1.0) * 0.5;
    let clip = mix(a, b, side);
    let delta = (b.xy / b.w - a.xy / a.w) * view.xy * 0.5 / view.z;
    let size = length(delta);
    let dir = select(delta / max(size, 0.0001), vec2f(1.0, 0.0), size < 0.0001);
    let offset = (dir * corner.x + vec2f(-dir.y, dir.x) * corner.y) * (style.x + 1.5);
    out.position = vec4f(clip.xy / clip.w + offset * (2.0 * view.z) / view.xy, view.w / clip.w, 1.0);
    out.local = vec2f(side * size, 0) + corner * (style.x + 1.5);
    out.invDepth = 1.0 / vec2f(a.w, b.w);
    out.bounds = vec4f(size, firstArc / a.w, lastArc / b.w, reveal * style.w);
    out.color = color;
    out.style = style;
    out.motion = vec4f(timing.zw, settings.jitter.w / max(view.w, 0.5 * (a.w + b.w)), settings.jitter.z);
    return out;
}

@fragment fn fs(p: Vertex) -> @location(0) vec4f {
    let len = p.bounds.x;
    let x = clamp(p.local.x, 0.0, len);
    let u = x / max(len, 0.0001);
    // Geometry has been expanded in screen space. Recover perspective-correct
    // world distances for both the advancing tip and the depth test.
    let depth = 1.0 / mix(p.invDepth.x, p.invDepth.y, u);
    let arc = mix(p.bounds.y, p.bounds.z, u) * depth;
    if (arc > p.bounds.w + 0.0001) { discard; }
    let dims = vec2i(textureDimensions(sceneDepth));
    let uv = p.position.xy / settings.viewport.xy + settings.jitter.xy;
    let texel = clamp(vec2i(uv * vec2f(dims)), vec2i(0), dims - 1);
    let z = textureLoad(sceneDepth, texel, 0);
    let wall = depth - settings.viewport.w / max(z, 1e-8);
    let occlusion = smoothstep(0.12, 0.5, wall);
    let radius = p.style.x;
    let r = length(vec2f(p.local.x - x, p.local.y));
    let mode = p.motion.x;
    var ink = 1.0 - smoothstep(radius - 0.55, radius + 0.55, r);
    var tint = p.color.rgb;
    var mask = 1.0;
    if (mode == 3.0) {
        let inner = radius - p.style.y;
        mask = mix(smoothstep(inner - 0.55, inner + 0.55, r), 1.0, p.motion.y);
    } else {
        let pixels = p.motion.z;
        let period = p.style.y + p.style.z;
        let age = settings.origin.w;
        if (period > 0.0) {
            let shift = select(0.0, age / 900.0, mode == 2.0 && p.motion.w > 0);
            let phase = fract(((p.bounds.y / p.invDepth.x) * pixels + x) / period - shift) * period;
            mask = 1.0 - smoothstep(p.style.y - 0.65, p.style.y + 0.65, phase);
        } else {
            let dash = fract(((p.bounds.y / p.invDepth.x) * pixels + x) / 16.0);
            mask = 1.0 - occlusion * smoothstep(0.57, 0.67, dash);
        }
        if (mode == 1.0 && p.motion.w > 0) {
            let phase = abs(fract(arc / p.style.w - age / 1550.0 + 0.5) - 0.5);
            let ratio = clamp(32.0 / max(pixels * p.style.w, 1.0), 0.13, 0.6);
            tint = mix(tint, settings.highlight.rgb, 1.0 - smoothstep(0.15 * ratio, 0.50 * ratio, phase));
        }
    }
    // Keep the path legible through occluders without writing to scene depth.
    let edge = (1.0 - smoothstep(radius + 0.1, radius + 1.35, r)) * 0.66;
    let alpha = mask * (ink + (1.0 - ink) * edge) * p.color.a * mix(1.0, 0.40, occlusion);
    return vec4f(tint * ink * alpha, alpha);
}
