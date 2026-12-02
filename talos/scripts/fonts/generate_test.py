import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont
import generate


def write_cn_originals(root):
    builder = FontBuilder(1000, isTTF=True)
    order = ['.notdef', 'A', 'custom_one']
    builder.setupGlyphOrder(order)
    builder.setupCharacterMap({65: 'A', 0x4e00: 'custom_one'})
    builder.setupGlyf({name: TTGlyphPen(None).glyph() for name in order})
    builder.setupHorizontalMetrics({name: (500, 0) for name in order})
    builder.setupHorizontalHeader(ascent=800, descent=-200)
    builder.setupNameTable({'familyName': 'Test', 'styleName': 'Regular'})
    builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
    builder.setupPost()
    originals = root / 'src/assets/fonts_original/UD_ShinGo'
    originals.mkdir(parents=True)
    sources = {}
    for face, suffix in generate.FACES.items():
        file = originals / f'UDShinGo_CN_{suffix}.otf'
        builder.save(file)
        sources[f'CN-{face}'] = hashlib.sha256(file.read_bytes()).hexdigest()
    return sources


class ShardGenerationTest(unittest.TestCase):
    def test_glyph_packs_keep_names_together_and_merge_sparse_tails(self):
        layout = {'base': {'CN': 'A'}, 'labels': {'CN': ''.join(chr(0x4e00 + i) for i in range(750))},
                  'reading': {'CN': ''.join(chr(0x6000 + i) for i in range(900))},
                  'packing': {'target': 1024, 'minimum': 512, 'maximum': 1536}}
        coverage = {65} | set(range(0x4e00, 0x4e00 + 750)) | set(range(0x6000, 0x6000 + 900))
        # Widely separated codepoints must still fill real glyph-count packs.
        coverage.update(0x10000 + i * 30 for i in range(2200))
        groups = generate.partition(coverage, layout, 'CN')
        self.assertEqual(len(groups['labels']), 750)
        self.assertEqual(len(groups['reading']), 900)
        self.assertTrue(all(0 < len(points) <= 1536 for key, points in groups.items() if key != 'base'))
        union = set()
        for points in groups.values():
            self.assertFalse(union & points)
            union.update(points)
        self.assertEqual(union, coverage)

    def test_prose_policy_keeps_custom_coverage_in_residual_packs(self):
        layout = {
            'base': {'CN': 'A'},
            'labels': {'CN': '一二'},
            'reading': {'CN': '三四'},
            'packing': {'target': 1024, 'minimum': 2, 'maximum': 1536},
        }
        coverage = {65, 0x4E00, 0x4E8C, 0x4E09, 0x56DB, 0x4E94}
        harmony = generate.partition(coverage, layout, 'CN', 'h')
        ud = generate.partition(coverage, layout, 'CN', 'r')
        self.assertIn('reading', harmony)
        self.assertNotIn('reading', ud)
        self.assertTrue({0x4E09, 0x56DB}.issubset(set().union(*ud.values())))

    def test_web_shaping_keeps_ligatures_and_case_without_optional_alternate_closure(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / 'source.ttf'
            builder = FontBuilder(1000, isTTF=True)
            order = ['.notdef', 'A', 'B', 'AB', 'A.case', 'A.salt', 'A.jp78']
            builder.setupGlyphOrder(order)
            builder.setupCharacterMap({65: 'A', 66: 'B'})
            builder.setupGlyf({name: TTGlyphPen(None).glyph() for name in order})
            builder.setupHorizontalMetrics({name: (500, 0) for name in order})
            builder.setupHorizontalHeader(ascent=800, descent=-200)
            builder.setupNameTable({'familyName': 'Test', 'styleName': 'Regular'})
            builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
            builder.setupPost()
            addOpenTypeFeaturesFromString(builder.font, """
                feature liga { sub A B by AB; } liga;
                feature case { sub A by A.case; } case;
                feature salt { sub A by A.salt; } salt;
                feature jp78 { sub A by A.jp78; } jp78;
            """)
            builder.save(source)
            layout = {'version': 'v1', 'packing': {'target': 1024, 'minimum': 512, 'maximum': 1536}, 'base': {'CN': 'AB'}}
            with patch.object(generate, 'source_path', return_value=source):
                parts = generate.build_face(('CN', 'r', layout, str(directory), 0))[2]
            font = TTFont(directory / parts['base']['file'])
            self.assertEqual(set(font.getBestCmap()), {65, 66})
            features = {entry.FeatureTag for entry in font['GSUB'].table.FeatureList.FeatureRecord}
            self.assertEqual(features, {'liga', 'case'})
            # Web subsets strip private glyph names; verify the actual retained
            # substitutions and closure size rather than incidental glyph IDs.
            self.assertEqual(len(font.getGlyphOrder()), 5)
            lookups = font['GSUB'].table.LookupList.Lookup
            self.assertTrue(any(lookup.LookupType == 4 and 'A' in lookup.SubTable[0].ligatures
                                for lookup in lookups))
            self.assertTrue(any(lookup.LookupType == 1 and 'A' in lookup.SubTable[0].mapping
                                for lookup in lookups))
            font.close()
            self.assertTrue({'locl', 'vert', 'vrt2', 'kern', 'mark', 'mkmk', 'lnum', 'onum', 'tnum', 'case'} <= set(generate.LAYOUT_FEATURES))

    def test_real_subsets_cover_original_disjointly_and_keep_cached_urls(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            source = directory / 'source.ttf'
            builder = FontBuilder(1000, isTTF=True)
            characters = {65: 'A', **{0x4e00 + i: f'glyph{i}' for i in range(17)}}
            order = ['.notdef', *characters.values()]
            builder.setupGlyphOrder(order)
            builder.setupCharacterMap(characters)
            builder.setupGlyf({name: TTGlyphPen(None).glyph() for name in order})
            builder.setupHorizontalMetrics({name: (500, 0) for name in order})
            builder.setupHorizontalHeader(ascent=800, descent=-200)
            builder.setupNameTable({'familyName': 'Test', 'styleName': 'Regular'})
            builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
            builder.setupPost()
            builder.save(source)
            layout = {'version': 'v1', 'packing': {'target': 4, 'minimum': 2, 'maximum': 6}, 'base': {'CN': 'A'}}
            job = ('CN', 'r', layout, str(directory), 0)
            with patch.object(generate, 'source_path', return_value=source):
                _, _, parts = generate.build_face(job)
                coverage = set()
                for part in parts.values():
                    font = TTFont(directory / part['file'])
                    actual = set(font.getBestCmap())
                    self.assertFalse(coverage & actual)
                    coverage.update(actual)
                    font.close()
                self.assertEqual(coverage, set(characters))
                before = {part['file']: (directory / part['file']).read_bytes() for part in parts.values()}
                self.assertEqual(generate.build_face(job)[2], parts)
                layout['base']['CN'] += chr(0x4e04)
                with patch.object(generate.subset.Subsetter, 'subset', autospec=True,
                                  side_effect=generate.subset.Subsetter.subset) as subsetter:
                    updated = generate.build_face(job)[2]
                self.assertEqual(subsetter.call_count, 2)
                self.assertEqual(parts.keys(), updated.keys())
                self.assertEqual(
                    {key for key in parts if parts[key] != updated[key]},
                    {'base', 'full1'},
                )
                for key in parts.keys() - {'base', 'full1'}:
                    file = updated[key]['file']
                    self.assertEqual(before[file], (directory / file).read_bytes())
                # Empty buckets disappear without shifting unrelated IDs, and
                # short residuals stay below their original bucket boundary.
                layout['base']['CN'] += ''.join(chr(point) for point in range(0x4e03, 0x4e07))
                groups = generate.partition(set(characters), layout, 'CN', 'r')
                self.assertNotIn('full1', groups)
                self.assertIn('full2', groups)
                layout['sources'] = {'CN-r': hashlib.sha256(b'changed').hexdigest()}
                with self.assertRaisesRegex(RuntimeError, 'Original font changed'):
                    generate.build_face(job)

    def test_index_out_writes_exact_generated_index(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            output = root / 'out'
            index_out = root / 'sync/index.json'
            source = root / 'source.ttf'
            builder = FontBuilder(1000, isTTF=True)
            characters = {65: 'A', 0x4e00: 'one'}
            order = ['.notdef', *characters.values()]
            builder.setupGlyphOrder(order)
            builder.setupCharacterMap(characters)
            builder.setupGlyf({name: TTGlyphPen(None).glyph() for name in order})
            builder.setupHorizontalMetrics({name: (500, 0) for name in order})
            builder.setupHorizontalHeader(ascent=800, descent=-200)
            builder.setupNameTable({'familyName': 'Test', 'styleName': 'Regular'})
            builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
            builder.setupPost()
            builder.save(source)
            tiers = {region: 'A一' for region in ('CN', 'HK', 'JP')}
            with patch.object(generate, 'source_path', return_value=source):
                with patch.object(generate, 'LAYOUT', root / 'layout.json'):
                    with patch.object(generate, 'ProcessPoolExecutor') as pool_cls:
                        pool_cls.return_value.__enter__.return_value.map.side_effect = lambda fn, jobs: list(map(fn, jobs))
                        (root / 'layout.json').write_text(json.dumps({
                            'version': 'v1',
                            'packing': {'target': 1024, 'minimum': 512, 'maximum': 1536},
                            'sources': {
                                f'{region}-{face}': hashlib.sha256(source.read_bytes()).hexdigest()
                                for region in ('CN', 'HK', 'JP')
                                for face in ('b', 'db', 'm', 'r', *(['h'] if region != 'JP' else []))
                            },
                        }))
                        generate.generate(output, {'base': tiers, 'labels': {r: '' for r in tiers}, 'reading': {r: '' for r in tiers}}, workers=1, index_out=index_out)
            self.assertEqual(index_out.read_text(), (output / 'index.json').read_text())

    def test_byte_affecting_generator_change_rebuilds_warm_shards(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            layout = root / 'layout.json'
            layout.write_text(json.dumps({
                'version': 'v1',
                'packing': {'target': 4, 'minimum': 2, 'maximum': 6},
                'sources': write_cn_originals(root),
            }))
            tiers = root / 'tiers.json'
            tiers.write_text(json.dumps({'base': {'CN': 'A一'}, 'labels': {}, 'reading': {}}))
            original = Path(generate.__file__).read_text()
            v1 = root / 'v1.py'
            v2 = root / 'v2.py'
            v1.write_text(original)
            v2.write_text(original.replace(
                'options = subset.Options(**config)',
                'options = subset.Options(**config)\n        options.glyph_names = True',
            ))

            def build(script, output):
                result = subprocess.run([
                    sys.executable, str(script), '--root', str(root), '--layout', str(layout),
                    '--tiers', str(tiers), '--output', str(output), '--face', 'CN-r', '-j', '1',
                ], capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                index = json.loads((output / 'index.json').read_text())
                manifest = json.loads((output / index['CN']).read_text())
                shard = manifest['faces']['r']['base']['file']
                return shard, (output / shard).read_bytes()

            warm = root / 'warm'
            old_name, old_bytes = build(v1, warm)
            new_name, new_bytes = build(v2, warm)
            self.assertNotEqual(new_name, old_name)
            self.assertNotEqual(new_bytes, old_bytes)
            self.assertEqual((new_name, new_bytes), build(v2, root / 'clean'))

    def test_generate_reads_alternate_root_and_layout(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            project = directory / 'project'
            layout = directory / 'custom-layout.json'
            layout.write_text(json.dumps({
                'version': 'v1',
                'packing': {'target': 4, 'minimum': 2, 'maximum': 6},
                'sources': write_cn_originals(project),
            }))
            output = directory / 'out'
            with patch.object(generate, 'ProcessPoolExecutor') as pool_cls:
                pool_cls.return_value.__enter__.return_value.map.side_effect = lambda fn, jobs: list(map(fn, jobs))
                generate.generate(output, {'base': {'CN': 'A'}, 'labels': {}, 'reading': {}},
                                  workers=1, only=['CN-r'], project_root=project, layout_path=layout)
            index = json.loads((output / 'index.json').read_text())
            manifest = json.loads((output / index['CN']).read_text())
            self.assertEqual(manifest['packing'], {'target': 4, 'minimum': 2, 'maximum': 6})
            self.assertEqual(manifest['maps'], ['U+41', 'U+4E00'])


if __name__ == '__main__':
    unittest.main()
