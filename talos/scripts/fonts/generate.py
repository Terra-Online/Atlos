#!/usr/bin/env python3
"""Build immutable full-coverage WOFF2 shards from current catalog tiers."""
import argparse
import hashlib
import io
import json
import gzip
import subprocess
import tempfile
from concurrent.futures import ProcessPoolExecutor
from functools import partial
from pathlib import Path

import fontTools
from fontTools import subset
from fontTools.ttLib import TTFont
import brotli

ROOT = Path(__file__).resolve().parents[2]
LAYOUT = Path(__file__).with_name('layout-v1.json')
FACES = {'b': 'B', 'db': 'DB', 'm': 'M', 'r': 'R'}
# Keep normal script shaping (including localized/vertical CJK forms) and the
# explicit features used by app CSS. Preserving every optional alternate causes
# layout closure to pull thousands of unused glyphs into each small UI pack.
LAYOUT_FEATURES = sorted(set(subset.Options().layout_features) | {'case', 'lnum', 'onum', 'tnum'})

# Semantic packs describe the preferred face for their normal text path.  A
# character omitted from a face-specific semantic pack remains in `full`, so
# every original cmap glyph is still available to custom text and fallbacks.
# Harmony is the primary prose face for CN/HK; JP prose uses UD faces.
SEMANTIC_FACE_POLICY = {
    'reading': {
        'CN': {'h'},
        'HK': {'h'},
        # Japanese has no Harmony face; keep the prose pack on every UD
        # weight because components may declare a weight-specific stack.
        'JP': {'b', 'db', 'm', 'r'},
    },
}


def digest(data):
    return hashlib.sha256(data).hexdigest()[:20]


def encode_ranges(points):
    ranges = []
    for point in sorted(points):
        if ranges and point == ranges[-1][1] + 1:
            ranges[-1][1] = point
        else:
            ranges.append([point, point])
    return ','.join(f'U+{a:X}' if a == b else f'U+{a:X}-{b:X}' for a, b in ranges)


def write_atomic(target, data):
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as file:
        temporary = Path(file.name)
    try:
        temporary.write_bytes(data)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def write_immutable(directory, stem, extension, data):
    name = f'{stem}-{digest(data)}.{extension}'
    target = directory / name
    if not target.exists():
        write_atomic(target, data)
    elif target.read_bytes() != data:
        raise RuntimeError(f'Immutable resource collision: {target}')
    return name


def source_path(region, face, project_root=ROOT):
    if face == 'h':
        return project_root / 'src/assets/fonts_original/Harmony' / f'HMSans_{"SC" if region == "CN" else "TC"}.ttf'
    suffix = 'ttf' if region == 'HK' else 'otf'
    return project_root / 'src/assets/fonts_original/UD_ShinGo' / f'UDShinGo_{region}_{FACES[face]}.{suffix}'


def buckets(points, packing):
    if len(points) <= packing['maximum']:
        return [points]
    target = packing['target']
    chunks = [points[i:i + target] for i in range(0, len(points), target)]
    if len(chunks[-1]) < packing['minimum']:
        tail = chunks[-2] + chunks[-1]
        if len(tail) <= packing['maximum']:
            chunks[-2:] = [tail]
        else:
            split = len(tail) // 2
            chunks[-2:] = [tail[:split], tail[split:]]
    return chunks


def partition(coverage, layout, region, face=None):
    groups = {}
    remaining = set(coverage)
    for key in ('base', 'labels', 'reading'):
        allowed = SEMANTIC_FACE_POLICY.get(key, {}).get(region)
        if face is not None and allowed is not None and face not in allowed:
            continue
        points = list(dict.fromkeys(ord(char) for char in layout.get(key, {}).get(region, '')))
        points = [point for point in points if point in remaining]
        remaining.difference_update(points)
        chunks = [points] if key == 'base' else buckets(points, layout['packing'])
        for i, chunk in enumerate(chunks):
            if chunk:
                groups[key if len(chunks) == 1 else f'{key}{i}'] = set(chunk)

    # Fix bucket boundaries before subtracting semantic tiers. Residual holes,
    # including empty and undersized buckets, must never renumber later packs.
    for i, chunk in enumerate(buckets(sorted(coverage), layout['packing'])):
        residual = remaining.intersection(chunk)
        if residual:
            groups[f'full{i}'] = residual
    return groups


def subset_config():
    return {
        'flavor': 'woff2',
        'desubroutinize': True,
        'layout_features': LAYOUT_FEATURES,
        'recalc_timestamp': False,
    }


def build_face(job, project_root=ROOT):
    region, face, layout, output, limit, *shared = job
    output = Path(output)
    file = source_path(region, face) if project_root == ROOT else source_path(region, face, project_root)
    source = file.read_bytes()
    source_hash = hashlib.sha256(source).hexdigest()
    expected = layout.get('sources', {}).get(f'{region}-{face}')
    if expected and source_hash != expected:
        raise RuntimeError(f'Original font changed: {region}/{face}. Freeze a new layout version.')
    config = subset_config()
    generator_hash = hashlib.sha256(Path(__file__).resolve().read_bytes()).hexdigest()
    toolchain = (source_hash, generator_hash, config, fontTools.__version__, brotli.__version__)
    cache = output / f'.{region}-{face}.json'
    saved = json.loads(cache.read_text()).get('shards', {}) if not limit and cache.exists() else {}
    original = TTFont(io.BytesIO(source), recalcTimestamp=False)
    coverage = set(original.getBestCmap())
    original.close()
    groups = (
        partition(shared[0], layout, region, face)
        if shared
        else partition(coverage, layout, region, face)
    )
    parts = {}
    current = {}
    for i, (key, points) in enumerate(groups.items()):
        points = set(points) & coverage
        if not points:
            continue
        if limit and i >= limit:
            break
        codepoints = sorted(points)
        signature = digest(json.dumps([toolchain, codepoints]).encode())
        cached = saved.get(key)
        if cached and cached['signature'] == signature:
            part = cached['part']
            file = output / part['file']
            if file.is_file() and file.stem.endswith('-' + digest(file.read_bytes())):
                parts[key] = part
                current[key] = cached
                continue

        options = subset.Options(**config)
        font = TTFont(io.BytesIO(source), recalcTimestamp=config['recalc_timestamp'])
        subsetter = subset.Subsetter(options=options)
        subsetter.populate(unicodes=codepoints)
        subsetter.subset(font)
        if set(font.getBestCmap()) != points:
            raise RuntimeError(f'Subset cmap differs from its partition: {region}/{face}/{key}')
        font.flavor = config['flavor']
        buffer = io.BytesIO()
        font.save(buffer)
        font.close()
        data = buffer.getvalue()
        parts[key] = {
            'file': write_immutable(output, f'{region}-{face}-{key}', 'woff2', data),
            'coverage': encode_ranges(points),
            'bytes': len(data),
            'characters': len(points),
        }
        current[key] = {'signature': signature, 'part': parts[key]}
    if not limit:
        covered = set()
        for points in groups.values():
            points = points & coverage
            if covered & points:
                raise RuntimeError(f'Overlapping coverage: {region}/{face}')
            covered.update(points)
        if covered != coverage:
            raise RuntimeError(f'Incomplete coverage: {region}/{face}')
        if current != saved:
            write_atomic(cache, json.dumps({'shards': current}).encode())
    print(f'{region}/{face}: {len(parts)} shards, {sum(saved.get(key) == value for key, value in current.items())} cached', flush=True)
    return region, face, parts


def generate(output, tiers, workers=4, limit=0, only=None, index_out=None, project_root=ROOT, layout_path=None):
    if layout_path is None:
        layout_path = LAYOUT if project_root == ROOT else project_root / 'scripts/fonts/layout-v1.json'
    layout = json.loads(layout_path.read_text())
    layout.update({key: tiers[key] for key in ('base', 'labels', 'reading')})
    output.mkdir(parents=True, exist_ok=True)
    shared = {}
    for region in layout['base']:
        union = set()
        for face in FACES:
            file = source_path(region, face) if project_root == ROOT else source_path(region, face, project_root)
            if hashlib.sha256(file.read_bytes()).hexdigest() != layout['sources'][f'{region}-{face}']:
                raise RuntimeError(f'Original font changed: {region}/{face}. Freeze a new layout version.')
            font = TTFont(file, lazy=True)
            union.update(font.getBestCmap())
            font.close()
        shared[region] = union
    jobs = [(region, face, layout, str(output), limit, *([shared[region]] if face != 'h' else []))
            for region in layout['base'] for face in [*FACES, *(['h'] if region != 'JP' else [])]
            if not only or f'{region}-{face}' in only]
    with ProcessPoolExecutor(max_workers=workers) as pool:
        faces = list(pool.map(partial(build_face, project_root=project_root), jobs))
    index = {}
    report = {}
    for region in layout['base']:
        region_faces = {face: parts for r, face, parts in faces if r == region}
        if not region_faces:
            continue
        # Intern repeated maps across weights instead of repeating ranges in JSON.
        maps = []
        def intern(value):
            if value not in maps:
                maps.append(value)
            return maps.index(value)
        manifest_faces = {}
        for face, parts in region_faces.items():
            manifest_faces[face] = {
                key: {
                    'file': p['file'],
                    'map': intern(p['coverage']),
                    'bytes': p['bytes'],
                }
                for key, p in parts.items()
            }
        manifest = {'version': layout['version'], 'region': region, 'packing': layout['packing'], 'maps': maps, 'faces': manifest_faces}
        data = json.dumps(manifest, separators=(',', ':')).encode()
        index[region] = write_immutable(output, region, 'json', data)
        report[region] = {
            'manifestBytes': len(data), 'manifestGzipBytes': len(gzip.compress(data)),
            'shards': sum(map(len, region_faces.values())),
            'totalBytes': sum(p['bytes'] for parts in region_faces.values() for p in parts.values()),
            'baseBytes': {face: parts['base']['bytes'] for face, parts in region_faces.items()},
            'faceShards': {face: len(parts) for face, parts in region_faces.items()},
            'charactersPerShard': {face: [p['characters'] for p in parts.values()] for face, parts in region_faces.items()},
        }
    write_atomic(output / 'report.json', (json.dumps(report, indent=2) + '\n').encode())
    index_bytes = (json.dumps(index, indent=2) + '\n').encode()
    write_atomic(output / 'index.json', index_bytes)
    if index_out is not None:
        index_out.parent.mkdir(parents=True, exist_ok=True)
        write_atomic(index_out, index_bytes)
    print(json.dumps(report, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=ROOT, help='Project root for font originals and catalogs.')
    parser.add_argument('--layout', type=Path, help='Layout JSON (defaults to scripts/fonts/layout-v1.json under the project root).')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--tiers', type=Path, help='Tier JSON from catalog.mjs (computed automatically when omitted).')
    parser.add_argument('--index-out', type=Path, help='Optional atomic copy of the generated index JSON.')
    parser.add_argument('-j', '--workers', type=int, default=4)
    parser.add_argument('--limit', type=int, default=0, help='Diagnostic: only generate first N shards per face.')
    parser.add_argument('--face', action='append', help='Diagnostic: CN-r, HK-r, JP-r or CN-h.')
    args = parser.parse_args()
    project_root = args.root.resolve()
    default_output = project_root / '.cache/font-shards/v1'
    output = args.output or default_output
    if (args.limit or args.face) and output.resolve() == default_output:
        parser.error('Diagnostic face/limit selections require a temporary --output directory.')
    tiers = json.loads(args.tiers.read_text() if args.tiers else subprocess.check_output(
        ['node', 'scripts/fonts/catalog.mjs', '--print-tiers', '--root', str(project_root)], cwd=project_root,
    ))
    generate(output, tiers, max(1, args.workers), args.limit, args.face, args.index_out,
             project_root=project_root, layout_path=args.layout)


if __name__ == '__main__':
    main()
