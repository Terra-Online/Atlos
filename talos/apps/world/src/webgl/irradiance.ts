// The 390-slice texture contains three 128-slice clipmaps with a border
// on either side of Z. Fold their levels onto Y for 256³ devices. A fits
// in a 3D texture with two extra wrap rows per level. B has three channel
// bands per level, so its 576 rows need a 2D array and explicit Z filtering.
export function foldIrradiance(source: string) {
    const prefix = /var (irradiance|coarse)B: texture_3d<f32>/.exec(source)?.[1];
    if (!prefix) return source;
    return source.replace('var ' + prefix + 'B: texture_3d<f32>', 'var ' + prefix + 'B: texture_2d_array<f32>')
        .replaceAll('textureSampleLevel(' + prefix + 'A, ' + prefix + 'Repeat, ', 'worldVolumeA(')
        .replaceAll('textureSampleLevel(' + prefix + 'B, ' + prefix + 'Clamp, ', 'worldVolumeB(') + `
fn worldVolumeA(uv: vec3f, lod: f32) -> vec4f {
  let level = floor(uv.z * 3f);
  let y = (level * 66f + 1f + uv.y * 64f) / 198f;
  return textureSampleLevel(${prefix}A, ${prefix}Repeat, vec3f(uv.x, y, uv.z * 3f - level), lod);
}
fn worldVolumeB(uv: vec3f, lod: f32) -> vec4f {
  let level = floor(uv.z * 3f);
  let xy = vec2f(uv.x, (level + uv.y) / 3f);
  let z = clamp(uv.z * 390f - level * 130f - 0.5f, 1f, 128f);
  let below = i32(floor(z));
  let a = textureSampleLevel(${prefix}B, ${prefix}Clamp, xy, below, lod);
  let b = textureSampleLevel(${prefix}B, ${prefix}Clamp, xy, min(below + 1, 128), lod);
  return mix(a, b, fract(z));
}
`;
}
