#!/usr/bin/env python3
"""Build immutable full-coverage WOFF2 shards from current catalog tiers."""
import argparse
import gzip
import hashlib
import inspect
import io
import json
import os
import subprocess
import tempfile
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

import fontTools
from fontTools import subset
from fontTools.ttLib import TTFont
import brotli

ROOT = Path(__file__).resolve().parents[2]
LAYOUT = Path(__file__).with_name('layout-v1.json')
FACES = {'b': 'B', 'db': 'DB', 'm': 'M', 'r': 'R'}
# Subsetting and Brotli are CPU-bound, with sizeable working sets per process.
DEFAULT_WORKERS = min(12, getattr(os, 'process_cpu_count', os.cpu_count)() or 4)
SHARDS_PER_JOB = 3
# Preserve cache signatures from the original v1 generator for this encoder.
V1_ENCODER = '95176fa0cf00079c837079b23cb3297f5db8b13662d6b32ed207589cf276d6eb'
V1_GENERATOR = 'e05fd6e96094a93ea4dc6920ffbadfdb05f22e7ebf0c4962aa40373442fcc090'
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
    content_hash = digest(data)
    name = f'{stem}-{content_hash}.{extension}'
    target = directory / name
    try:
        existing = target.read_bytes()
    except FileNotFoundError:
        write_atomic(target, data)
    else:
        if existing != data:
            if digest(existing) == content_hash:
                raise RuntimeError(f'Immutable resource collision: {target}')
            write_atomic(target, data)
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


def verify_source(source, expected, region, face):
    source_hash = hashlib.sha256(source).hexdigest()
    if expected is not None and source_hash != expected:
        raise RuntimeError(f'Original font changed: {region}/{face}. Freeze a new layout version.')
    return source_hash


def shard_encoder_hash():
    # Cache identity follows the bytes and metadata written for one shard.
    # Planning, process scheduling and manifest assembly can change independently.
    functions = (encode_part, encode_ranges, write_immutable, digest)
    source = '\n'.join(inspect.getsource(function) for function in functions)
    encoder = hashlib.sha256(source.encode()).hexdigest()
    return V1_GENERATOR if encoder == V1_ENCODER else encoder


def read_shard_cache(file):
    try:
        cache = json.loads(file.read_bytes())
    except (OSError, ValueError):
        return {}
    shards = cache.get('shards') if isinstance(cache, dict) else None
    return shards if isinstance(shards, dict) else {}


def read_cached_part(output, entry, signature, stem, codepoints):
    if not isinstance(entry, dict) or entry.get('signature') != signature:
        return None
    part = entry.get('part')
    name = part.get('file') if isinstance(part, dict) else None
    if not isinstance(name, str) or not name.startswith(f'{stem}-') or Path(name).name != name:
        return None
    try:
        data = (output / name).read_bytes()
    except OSError:
        return None
    if (name == f'{stem}-{digest(data)}.woff2' and part.get('coverage') == encode_ranges(codepoints)
            and part.get('bytes') == len(data) and part.get('characters') == len(codepoints)):
        return data
    return None


class Face:
    def __init__(self, region, face, path, coverage, groups, toolchain, output, limit, seed):
        self.region = region
        self.face = face
        self.path = path
        self.source_hash = toolchain[0]
        self.cache = output / f'.{region}-{face}.json'
        self.limit = limit
        self.saved = read_shard_cache(self.cache) if not limit else {}
        seeded = read_shard_cache(seed / self.cache.name) if seed is not None else {}
        self.current = {}
        self.pending = []
        self.restored = 0
        covered = set()
        for i, (key, points) in enumerate(groups.items()):
            points = points & coverage
            if not points:
                continue
            if limit and i >= limit:
                break
            if covered & points:
                raise RuntimeError(f'Overlapping coverage: {region}/{face}')
            covered.update(points)
            codepoints = sorted(points)
            signature = digest(json.dumps([toolchain, codepoints]).encode())
            stem = f'{region}-{face}-{key}'
            cached = self.saved.get(key)
            if read_cached_part(output, cached, signature, stem, codepoints) is not None:
                self.current[key] = cached
                continue
            if seeded:
                candidate = seeded.get(key)
                data = read_cached_part(seed, candidate, signature, stem, codepoints)
                if data is not None:
                    write_immutable(output, stem, 'woff2', data)
                    self.current[key] = candidate
                    self.restored += 1
                    continue
            self.current[key] = {'signature': signature}
            self.pending.append((key, codepoints))
        if not limit and covered != coverage:
            raise RuntimeError(f'Incomplete coverage: {region}/{face}')

    def finish(self):
        if not self.limit and self.current != self.saved:
            write_atomic(self.cache, json.dumps({'shards': self.current}).encode())
        count = len(self.current) - len(self.pending) - self.restored
        print(f'{self.region}/{self.face}: {len(self.current)} shards, '
              f'{count} cached, {self.restored} restored', flush=True)
        return self.region, self.face, {key: value['part'] for key, value in self.current.items()}


def encode_part(source, codepoints, config, output, region, face, key):
    options = subset.Options(**config)
    with TTFont(io.BytesIO(source), recalcTimestamp=config['recalc_timestamp']) as font:
        subsetter = subset.Subsetter(options=options)
        subsetter.populate(unicodes=codepoints)
        subsetter.subset(font)
        if set(font.getBestCmap()) != set(codepoints):
            raise RuntimeError(f'Subset cmap differs from its partition: {region}/{face}/{key}')
        font.flavor = config['flavor']
        buffer = io.BytesIO()
        font.save(buffer)
    data = buffer.getvalue()
    return {
        'file': write_immutable(output, f'{region}-{face}-{key}', 'woff2', data),
        'coverage': encode_ranges(codepoints),
        'bytes': len(data),
        'characters': len(codepoints),
    }


def build_shards(region, face, path, source_hash, output, config, shards):
    source = path.read_bytes()
    verify_source(source, source_hash, region, face)
    return {key: encode_part(source, codepoints, config, output, region, face, key)
            for key, codepoints in shards}


def plan_faces(layout, output, limit, only, project_root, config, seed):
    toolchain = (shard_encoder_hash(), config, fontTools.__version__, brotli.__version__)
    sources = layout.get('sources', {})
    faces = []
    for region in layout['base']:
        originals = {}
        shared = set()
        coverage_by_cmap = {}
        for face in [*FACES, *(['h'] if region != 'JP' else [])]:
            selected = not only or f'{region}-{face}' in only
            if face == 'h' and not selected:
                continue
            path = source_path(region, face, project_root)
            source = path.read_bytes()
            key = f'{region}-{face}'
            expected = sources[key] if face in FACES else sources.get(key)
            source_hash = verify_source(source, expected, region, face)
            with TTFont(io.BytesIO(source), lazy=True) as font:
                # Weights with identical cmap tables share coverage, even
                # though each original has its own digest and shard signatures.
                cmap = font.getTableData('cmap')
                coverage = coverage_by_cmap.get(cmap)
                if coverage is None:
                    # Only the cmap keys matter here. Synthetic names avoid
                    # reading the CFF or post glyph names to get those keys.
                    names = [f'glyph{gid:05d}' for gid in range(1, font['maxp'].numGlyphs)]
                    font.setGlyphOrder(['.notdef', *names])
                    coverage = frozenset(font.getBestCmap())
                    coverage_by_cmap[cmap] = coverage
            if face in FACES:
                shared.update(coverage)
            if selected:
                originals[face] = (path, source_hash, coverage)
        for face, (path, source_hash, coverage) in originals.items():
            groups = partition(shared if face in FACES else coverage, layout, region, face)
            faces.append(Face(region, face, path, coverage, groups, (source_hash, *toolchain), output, limit, seed))
    return faces


def build_faces(plans, output, config, workers):
    # Give workers smaller batches of the same source to avoid a tail of
    # slow faces, while sharing each source read across a few subsets.
    jobs = []
    remaining = {}
    completed = {}
    for plan in plans:
        if not plan.pending:
            completed[plan] = plan.finish()
            continue
        batches = [plan.pending[i:i + SHARDS_PER_JOB] for i in range(0, len(plan.pending), SHARDS_PER_JOB)]
        jobs.extend((plan, batch) for batch in batches)
        remaining[plan] = len(batches)
    # Queue larger batches first so small shards can fill the end of the run.
    jobs.sort(key=lambda job: sum(len(points) for _, points in job[1]), reverse=True)

    def arguments(plan, batch):
        return plan.region, plan.face, plan.path, plan.source_hash, output, config, batch

    def record(plan, parts):
        for key, part in parts.items():
            plan.current[key]['part'] = part
        remaining[plan] -= 1
        if remaining[plan] == 0:
            completed[plan] = plan.finish()

    if workers > 1 and len(jobs) > 1:
        with ProcessPoolExecutor(max_workers=min(workers, len(jobs))) as pool:
            futures = {pool.submit(build_shards, *arguments(plan, batch)): plan for plan, batch in jobs}
            for future in as_completed(futures):
                record(futures[future], future.result())
    else:
        for plan, batch in jobs:
            record(plan, build_shards(*arguments(plan, batch)))
    return [completed[plan] for plan in plans]


def generate(output, tiers, workers=DEFAULT_WORKERS, limit=0, only=None, index_out=None,
             project_root=ROOT, layout_path=None, seed=None):
    if layout_path is None:
        layout_path = LAYOUT if project_root == ROOT else project_root / 'scripts/fonts/layout-v1.json'
    layout = json.loads(layout_path.read_text())
    layout.update({key: tiers[key] for key in ('base', 'labels', 'reading')})
    output.mkdir(parents=True, exist_ok=True)
    config = subset_config()
    plans = plan_faces(layout, output, limit, only, project_root, config, seed)
    faces = build_faces(plans, output, config, workers)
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
    parser.add_argument('--seed', type=Path, help='Optional verified shard source with per-face cache metadata.')
    parser.add_argument('-j', '--workers', type=int, default=DEFAULT_WORKERS,
                        help='Maximum subset workers (default: available CPUs, up to 12).')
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
             project_root=project_root, layout_path=args.layout, seed=args.seed)


if __name__ == '__main__':
    main()
