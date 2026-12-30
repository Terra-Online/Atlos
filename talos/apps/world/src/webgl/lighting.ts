// A WebGL array has ordinary 2D layers. Pack one +X,-X,+Y,-Y,+Z,-Z
// sequence per probe, matching the layer order of the original cube array.
const probe = `
fn worldProbe(dir: vec3f, index: u32, level: f32) -> vec4f {
  let axis = abs(dir);
  var face: u32;
  var uv: vec2f;
  if (axis.x >= axis.y && axis.x >= axis.z) {
    face = select(1u, 0u, dir.x >= 0);
    uv = vec2f(select(dir.z, -dir.z, dir.x >= 0), -dir.y) / max(axis.x, 1e-12);
  } else if (axis.y >= axis.z) {
    face = select(3u, 2u, dir.y >= 0);
    uv = vec2f(dir.x, select(-dir.z, dir.z, dir.y >= 0)) / axis.y;
  } else {
    face = select(5u, 4u, dir.z >= 0);
    uv = vec2f(select(-dir.x, dir.x, dir.z >= 0), -dir.y) / axis.z;
  }
  return textureSampleLevel(reflectionProbesTex, reflectionSampler, uv * 0.5 + 0.5, index * 6u + face, level);
}
`;

export function cubeLayers(source: string) {
    if (!source.includes('texture_cube_array')) return source;
    return source.replace('texture_cube_array<f32>', 'texture_2d_array<f32>')
        .replaceAll('textureSampleLevel(reflectionProbesTex, reflectionSampler, ', 'worldProbe(') + probe;
}

export function dryLighting(native: string) {
    // A dry frame has no reason to bind vertical occlusion, rain noise,
    // flow and ripples. Use those four units for the normal lighting path.
    const dry = native.replace('applyRainWetness(unpacked.surface, rel, geoN, unpacked.porosity)', 'unpacked.surface');
    if (dry === native) throw new Error('Missing deferred wetness stage');
    return dry;
}

// Rain introduces four more sampled textures. Material wetting is independent
// of lighting. Evaluate that part first and hand the three modified fields to
// the regular lighting path through two layers on the existing wetness unit.
export function wetLighting(native: string) {
    const start = native.indexOf('var s = applyRainWetness(');
    const end = native.indexOf('let n = (&s.normal);', start);
    const entry = native.indexOf('@fragment fn fsDeferredLighting', end);
    if (start < 0 || end < 0 || entry < 0) throw new Error('Missing rain surface calculation');
    // Lighting and its lower-resolution grid use different pixel coordinates.
    // Reuse both entry points so derivatives and the clamped last cell agree.
    const surface = native.slice(0, end) + `
  return Illumination(vec4f(s.normal, s.roughness), vec4f(s.albedo, 1f));
}
` + native.slice(entry).replace(/-> @location\(0\) vec4f \{\s+return shade\(position.xy, false\).radiance;/,
        `-> fsLightGrid_Output {
  let light = shade(position.xy, false);
  return fsLightGrid_Output(light.diffuse, light.radiance);`);
    const shade = (native.slice(0, start) + `
  var s = unpacked.surface;
  let surfaceNR = textureLoad(wetnessTexture, wetPixel, 0, 0);
  s.normal = surfaceNR.xyz;
  s.roughness = surfaceNR.w;
  s.albedo = textureLoad(wetnessTexture, wetPixel, 1, 0).xyz;
  ` + native.slice(end))
        .replace('var wetnessTexture: texture_2d<f32>', 'var wetnessTexture: texture_2d_array<f32>')
        .replace('fn shade(coord: vec2f, split: bool)', 'fn shade(coord: vec2f, split: bool, wetPixel: vec2i)')
        .replace('shade(position.xy, false)', 'shade(position.xy, false, vec2i(position.xy))')
        .replace(/(let light = shade\([^\n]+, true)\);/, '$1, vec2i(position.xy));');
    return { surface, shade };
}

export function waterLighting(native: string, compact: string) {
    // Water needs one more unit for its surface/configuration tables.
    // Keep the full reflection and cloud calculations with the scalar ramp.
    const ramp = /fn sunLook\([^]*?\n\}/;
    const direct = compact.match(ramp)?.[0];
    if (!direct) throw new Error('Missing water shadow function');
    return native.replace(ramp, direct);
}
