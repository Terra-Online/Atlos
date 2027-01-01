/**
 * Generate a second set of entry points at build time. Keep the internal
 * GBufferOut floats until the fragment returns, just like the native targets.
 * Only specialize the TypeGPU entry output, never its inputs or decal outputs.
 */
export function packedOutputs(wgsl: string): string {
	const fields = /struct (\w+_Output) \{\n  @location\(0\) emission: vec4f,\n  @location\(1\) gbufferA: vec4f,\n  @location\(2\) gbufferB: vec4f,/g;
	const entries = Array.from(wgsl.matchAll(fields), match => match[1]);
	if (!entries.length) throw new Error('Missing G-buffer entry output');
	let packed = wgsl.replace(fields, text => text.replaceAll(/(gbuffer[AB]): vec4f/g, '$1: u32'));
	for (const entry of entries) {
		const ctor = entry + '(';
		const original = ctor + 'out.emission, out.gbufferA, out.gbufferB,';
		const replacement = ctor + 'out.emission, packSurfaceWord(out.gbufferA), packSurfaceWord(out.gbufferB),';
		if (!packed.includes(original)) throw new Error('Expected G-buffer fields in ' + entry);
		packed = packed.replaceAll(original, replacement);
	}
	return packed + `

fn packSurfaceWord(value: vec4f) -> u32 {
  let q = vec4u(round(saturate(value) * vec4f(1023, 1023, 1023, 3)));
  return q.x | (q.y << 10u) | (q.z << 20u) | (q.w << 30u);
}`;
}
