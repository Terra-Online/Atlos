"""Offline regression checks for split archive downloads. Run with Python 3.10+."""

import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location('downloader', Path(__file__).with_name('world-download.py'))
downloader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(downloader)


class Downloads(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        content = io.BytesIO()
        self.payload = bytes(range(256)) * 200
        with zipfile.ZipFile(content, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr('Endfield_Data/StreamingAssets/VFS/group/test.chk', self.payload)
            archive.writestr('../escape.chk', b'bad')
        data = content.getvalue()
        # The compressed payload crosses part boundaries; central directory is in the final part.
        self.parts = [data[:40], data[40:100], data[100:]]
        self.links = self.root / 'links.json'
        self.links.write_text(json.dumps({'proxy_rsps': [{'get_latest_game_rsp': {'pkg': {
            'packs': [{'url': f'https://example.test/{i}', 'package_size': len(part)}
                      for i, part in enumerate(self.parts)],
        }}}]}))

    def ranges(self, url, start, length):
        return self.parts[int(url.rsplit('/', 1)[1])][start:start + length]

    def test_changed_manifest_is_rejected_before_fetching_ranges(self):
        with patch.object(downloader, 'fetch_range') as fetch:
            with self.assertRaisesRegex(ValueError, 'launcher response has changed'):
                downloader.SplitZip(self.links, self.root / 'cache', downloader.BLOCK, '0' * 64)
            fetch.assert_not_called()

    def test_split_zip64_locator_uses_the_full_archive_offset(self):
        data = io.BytesIO()
        # Force a ZIP64 central directory with ordinary local entries.
        with patch.object(zipfile, 'ZIP_FILECOUNT_LIMIT', 1):
            with zipfile.ZipFile(data, 'w') as archive:
                archive.writestr('test.chk', self.payload)
                archive.writestr('another.chk', b'ok')
        raw = data.getvalue()
        self.parts = [raw[:40], raw[40:100], raw[100:]]
        manifest = json.loads(self.links.read_text())
        manifest['proxy_rsps'][0]['get_latest_game_rsp']['pkg']['packs'][-1]['package_size'] = len(self.parts[-1])
        self.links.write_text(json.dumps(manifest))
        with patch.object(downloader, 'fetch_range', side_effect=self.ranges):
            reader = downloader.SplitZip(self.links, self.root / 'cache', 1024)
            self.addCleanup(reader.close)
            entry = reader.select('test.chk')
            self.assertEqual(entry.header_offset, 0)
            reader.extract(entry, self.root / 'install')
            self.assertEqual((self.root / 'install' / 'test.chk').read_bytes(), self.payload)

    def test_install_reserves_only_missing_files_and_rechecks_before_extracting(self):
        with patch.object(downloader, 'fetch_range', side_effect=self.ranges):
            archive = downloader.SplitZip(self.links, self.root / 'cache', downloader.BLOCK)
            self.addCleanup(archive.close)
            dest = self.root / 'install'
            entry = archive.select('test.chk')
            peak = archive.install_bytes([entry], dest)
            self.assertGreater(peak, len(self.payload))
            with self.assertRaisesRegex(OSError, 'reservation'):
                archive.install([entry], dest, reserve=0, admitted=peak - 1)
            self.assertFalse((dest / entry.filename).exists())
            archive.install([entry], dest, reserve=0, admitted=peak)
            self.assertEqual(archive.install_bytes([entry], dest), 0)

    def test_split_extract_resume_and_refuse_overwrite(self):
        with patch.object(downloader, 'fetch_range', side_effect=self.ranges):
            archive = downloader.SplitZip(self.links, self.root / 'cache', downloader.BLOCK)
            self.addCleanup(archive.close)
            entry = archive.select('test.chk')
            archive.extract(entry, self.root / 'install')
            output = self.root / 'install' / entry.filename
            self.assertEqual(output.read_bytes(), self.payload)
            with patch.object(downloader, 'fetch_range', side_effect=AssertionError('unexpected network')):
                archive.extract(entry, self.root / 'install')
            output.write_bytes(b'keep existing data')
            with self.assertRaisesRegex(ValueError, 'refusing to replace'):
                archive.extract(entry, self.root / 'install')
            self.assertEqual(output.read_bytes(), b'keep existing data')
            with self.assertRaisesRegex(ValueError, 'unsafe archive path'):
                archive.extract(archive.select('escape.chk'), self.root / 'install')
            self.assertFalse((self.root / 'escape.chk').exists())

    def test_interrupted_download_resumes_then_releases_verified_ranges(self):
        with patch.object(downloader, 'fetch_range', side_effect=self.ranges):
            archive = downloader.SplitZip(self.links, self.root / 'cache', downloader.BLOCK)
            self.addCleanup(archive.close)
            entry = archive.select('test.chk')
            output = self.root / 'install'
            def stop(url, start, length):
                if url.endswith('/2'):
                    raise OSError('disconnected')
                return self.ranges(url, start, length)
            with patch.object(downloader, 'fetch_range', side_effect=stop):
                with self.assertRaisesRegex(OSError, 'disconnected'):
                    archive.install([entry], output, reserve=0)
            self.assertFalse((output / entry.filename).exists())
            with patch.object(downloader, 'fetch_range', side_effect=self.ranges) as fetch:
                archive.install([entry], output, reserve=0)
                self.assertTrue(fetch.called)
                self.assertTrue(all(c.args[0].endswith('/2') for c in fetch.call_args_list))
            self.assertEqual((output / entry.filename).read_bytes(), self.payload)
            self.assertEqual(list(archive.cache.glob('[0-9]*')), [])

    def test_corrupt_payload_never_published(self):
        with patch.object(downloader, 'fetch_range', side_effect=self.ranges):
            archive = downloader.SplitZip(self.links, self.root / 'cache', downloader.BLOCK)
            self.addCleanup(archive.close)
            entry = archive.select('test.chk')
            entry.CRC ^= 1
            with self.assertRaisesRegex(ValueError, 'CRC mismatch'):
                archive.install([entry], self.root / 'install', reserve=0)
            self.assertFalse((self.root / 'install' / entry.filename).exists())
            self.assertEqual(list(archive.cache.glob('[0-9]*')), [])
            entry.CRC ^= 1
            archive.install([entry], self.root / 'install', reserve=0)
            self.assertEqual((self.root / 'install' / entry.filename).read_bytes(), self.payload)

    def test_zip64_locator_uses_joined_offsets(self):
        stream = io.BytesIO()
        with patch.object(zipfile, 'ZIP64_LIMIT', 64):
            with zipfile.ZipFile(stream, 'w') as archive:
                archive.writestr('first.bin', b'x' * 1024)
                archive.writestr('wanted.chk', b'ok')
        data = stream.getvalue()
        self.assertIn(b'PK\x06\x07', data)
        self.parts = [data[:500], data[500:900], data[900:]]
        links = json.loads(self.links.read_text())
        for part, block in zip(links['proxy_rsps'][0]['get_latest_game_rsp']['pkg']['packs'], self.parts):
            part['package_size'] = len(block)
        self.links.write_text(json.dumps(links))
        with patch.object(downloader, 'fetch_range', side_effect=self.ranges):
            archive = downloader.SplitZip(self.links, self.root / 'cache', downloader.BLOCK)
            self.addCleanup(archive.close)
            archive.extract(archive.select('wanted.chk'), self.root / 'install')
            self.assertEqual((self.root / 'install/wanted.chk').read_bytes(), b'ok')

    def test_server_ignoring_range_is_rejected(self):
        response = io.BytesIO(b'full archive')
        response.status = 200
        response.headers = {}
        with patch.object(downloader.urllib.request, 'urlopen', return_value=response), \
                patch.object(downloader.time, 'sleep'):
            with self.assertRaises(ValueError):
                downloader.fetch_range('https://example.test/0', 2, 3)


if __name__ == '__main__':
    unittest.main()
