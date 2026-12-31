import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sourceRoot } from '../../../../integrations/noclip/paths.ts';
import { optionalLayersPath } from './local-sources.mjs';

// The placement reader and its binary decoders must come from the same extractor.
// The viewer cache can predate the package generation used by the Layers author.
const root = optionalLayersPath('extractor', { fallback: sourceRoot });
const legacy = resolve(root) !== sourceRoot;
const extractor = legacy ? createRequire(join(root, 'packages/extractor/package.json')) : undefined;
const load = (entry, external = entry) => extractor ? import(pathToFileURL(extractor.resolve(external))) : import(entry);
export const { PackedPackage } = await load('@endfield/noclip-packer/pipeline/read-package', './src/pack/read-package.ts');
export const { DrawRole, SPIN_FLOATS } = await load('@endfield/noclip-format/instances', '@endfield-noclip/package-format/instances');
export const { decodeGeometryBlob, GEOMETRY_VERTEX_FORMATS, GeometryFlags, GeometryStreamFlags,
    GeometryVertexFormat, VertexAttribute } = await load('@endfield/noclip-format/geometry', '@endfield-noclip/package-format/geometry');
export const { MeshoptDecoder } = await load('meshoptimizer/decoder');
