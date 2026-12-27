import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { optionalLayersPath } from './local-sources.mjs';

// The placement reader and its binary decoders must come from the same extractor.
// The viewer cache can predate the package generation used by the Layers author.
const root = optionalLayersPath('extractor', { fallback: resolve(import.meta.dirname, '../../../../.cache/noclip') });
const extractor = createRequire(join(root, 'packages/extractor/package.json'));
const load = (entry) => import(pathToFileURL(extractor.resolve(entry)));
export const { PackedPackage } = await load('./src/pack/read-package.ts');
export const { DrawRole, SPIN_FLOATS } = await load('@endfield-noclip/package-format/instances');
export const { decodeGeometryBlob, GEOMETRY_VERTEX_FORMATS, GeometryFlags, GeometryStreamFlags,
    GeometryVertexFormat, VertexAttribute } = await load('@endfield-noclip/package-format/geometry');
export const { MeshoptDecoder } = await load('meshoptimizer/decoder');
