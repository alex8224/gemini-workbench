"""No real processes, sockets, user profiles or approvals in these tests."""
import asyncio
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location('enhanced_launcher', Path(__file__).with_name('launcher.py'))
L = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(L)


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.here = self.root / 'windows_debug'
        self.here.mkdir()
        self.source = self.root / 'app-1.24.1'
        (self.source / 'resources').mkdir(parents=True)
        (self.source / 'Gemini.exe').write_bytes(b'original-exe')
        (self.source / 'resources/app.asar').write_bytes(b'original-asar')
        (self.source / 'GEMINI_BUILD_INFO.txt').write_text('version=1.24.1\narch=x64\nchannel=prod\n')
        self.adapter = {'arch': 'x64', 'source': {n: L.digest(self.source / n) for n in ['Gemini.exe', 'resources/app.asar']},
                        'patched': {n: L.hashlib.sha256(b'patched-' + n.encode()).hexdigest() for n in ['Gemini.exe', 'resources/app.asar']}}
        (self.here / 'adapters.json').write_text(json.dumps({'adapters': {'1.24.1': self.adapter}}))
        for name, value in [('ROOT', self.root), ('HERE', self.here), ('STATE', self.here / 'state'), ('PROFILE', self.here / 'profile')]:
            p = patch.object(L, name, value); p.start(); self.addCleanup(p.stop)
        self.log = Mock()

    def make_copy(self):
        dest = self.here / 'app-1.24.1'
        L.shutil.copytree(self.source, dest)
        for name in self.adapter['patched']:
            (dest / name).write_bytes(b'patched-' + name.encode())
        return dest

    def test_identify_supported(self):
        self.assertEqual(L.identify(self.source), ('1.24.1', self.adapter))

    def test_selects_newest_version_and_rejects_unknown(self):
        newer = self.root / 'app-1.25.0'
        newer.mkdir()
        (newer / 'GEMINI_BUILD_INFO.txt').write_text('version=1.25.0\narch=x64')
        self.assertEqual(L.find_source(None), newer)
        with self.assertRaisesRegex(L.LaunchError, 'unsupported_build'):
            L.identify(L.find_source(None))
        self.assertEqual(L.find_source('app-1.24.1'), self.source)

    def test_no_installation_found(self):
        L.shutil.rmtree(self.source)
        with self.assertRaisesRegex(L.LaunchError, 'application_not_found'):
            L.find_source(None)

    def test_unknown_version_rejected(self):
        (self.source / 'GEMINI_BUILD_INFO.txt').write_text('version=9.9.9\narch=x64')
        with self.assertRaisesRegex(L.LaunchError, 'unsupported_build'):
            L.identify(self.source)

    def test_modified_source_rejected(self):
        (self.source / 'Gemini.exe').write_bytes(b'changed')
        with self.assertRaisesRegex(L.LaunchError, 'source_hash_mismatch'):
            L.identify(self.source)

    def test_outside_workspace_rejected(self):
        with self.assertRaisesRegex(L.LaunchError, 'workspace'):
            L.identify(self.root.parent / 'app-1.24.1')

    def test_existing_copy_verified_without_builder(self):
        dest = self.make_copy()
        self.assertEqual(L.prepare(self.source, '1.24.1', self.adapter, self.log), dest)
        self.log.event.assert_called_once()

    def test_extra_file_in_copy_rejected(self):
        dest = self.make_copy(); (dest / 'extra').touch()
        with self.assertRaisesRegex(L.LaunchError, 'file_set'):
            L.validate_copy(self.source, dest, self.adapter)

    def test_tampered_copy_rejected(self):
        dest = self.make_copy(); (dest / 'Gemini.exe').write_bytes(b'bad')
        with self.assertRaisesRegex(L.LaunchError, 'hash_mismatch'):
            L.validate_copy(self.source, dest, self.adapter)

    def test_build_staging_is_verified_then_renamed(self):
        builder = Mock()
        def build():
            L.shutil.copytree(builder.SOURCE, builder.DEST)
            for name in self.adapter['patched']:
                (builder.DEST / name).write_bytes(b'patched-' + name.encode())
        builder.main.side_effect = build
        with patch.object(L.importlib.util, 'module_from_spec', return_value=builder), patch.object(L.importlib.util, 'spec_from_file_location') as spec:
            dest = L.prepare(self.source, '1.24.1', self.adapter, self.log)
        self.assertTrue(dest.is_dir())
        self.assertEqual(list(self.here.glob('.staging-*')), [])
        L.validate_copy(self.source, dest, self.adapter)
        self.assertEqual((self.source / 'Gemini.exe').read_bytes(), b'original-exe')

    def test_failed_build_does_not_publish_partial_copy(self):
        builder = Mock()
        def fail():
            builder.DEST.mkdir(); raise ValueError('mock failure')
        builder.main.side_effect = fail
        with patch.object(L.importlib.util, 'module_from_spec', return_value=builder), patch.object(L.importlib.util, 'spec_from_file_location'):
            with self.assertRaises(ValueError):
                L.prepare(self.source, '1.24.1', self.adapter, self.log)
        self.assertFalse((self.here / 'app-1.24.1').exists())
        self.assertEqual(list(self.here.glob('.staging-*')), [])

    def test_correct_loopback_owner_accepted(self):
        dest = self.here / 'app-1.24.1'
        with patch.object(L, 'powershell', return_value=[{'address': '127.0.0.1', 'pid': 123, 'exe': str(dest / 'Gemini.exe'), 'profileOk': True}]):
            self.assertEqual(L.listener_owner(dest), 123)

    def test_wrong_owner_and_non_loopback_rejected(self):
        dest = self.here / 'app-1.24.1'
        for address, exe in [('0.0.0.0', str(dest / 'Gemini.exe')), ('::', str(dest / 'Gemini.exe')), ('127.0.0.1', str(self.source / 'Gemini.exe'))]:
            with self.subTest(address=address, exe=exe), patch.object(L, 'powershell', return_value=[{'address': address, 'pid': 123, 'exe': exe}]):
                with self.assertRaises(L.LaunchError): L.listener_owner(dest)

    def test_free_port_returns_none(self):
        with patch.object(L, 'powershell', return_value=[]): self.assertIsNone(L.listener_owner(self.here))

    def test_correct_exe_with_wrong_profile_rejected(self):
        dest = self.here / 'app-1.24.1'
        with patch.object(L, 'powershell', return_value=[{'address': '127.0.0.1', 'pid': 123, 'exe': str(dest / 'Gemini.exe'), 'profileOk': False}]):
            with self.assertRaises(L.LaunchError):
                L.listener_owner(dest)

    def test_reuse_does_not_start_app(self):
        with patch.object(L, 'listener_owner', return_value=123), patch.object(L.subprocess, 'Popen') as popen:
            self.assertEqual(asyncio.run(L.ensure_app(self.here, self.log)), 123)
            popen.assert_not_called()

    def test_start_only_loopback_and_separate_profile(self):
        with patch.object(L, 'listener_owner', side_effect=[None, 123]), patch.object(L.subprocess, 'Popen') as popen, patch.object(L.asyncio, 'sleep', new=unittest.mock.AsyncMock()):
            self.assertEqual(asyncio.run(L.ensure_app(self.here, self.log)), 123)
            args = popen.call_args.args[0]
            self.assertIn('--remote-debugging-address=127.0.0.1', args)
            self.assertIn('--remote-debugging-port=9222', args)
            self.assertIn('--user-data-dir=' + str(L.PROFILE), args)
            self.assertFalse(any('no-sandbox' in a or 'disable-web-security' in a for a in args))

    def test_journal_only_allowlisted_data(self):
        journal = L.Journal()
        journal.event('mock', mode='manual', command='secret', cookie='secret', payload='secret')
        record = json.loads(journal.path.read_text())
        self.assertNotIn('secret', journal.path.read_text())
        self.assertEqual(record['mode'], 'manual')
        self.assertEqual(json.loads((L.STATE / 'status.json').read_text())['event'], 'mock')

    def test_journal_rotation_bounded(self):
        logs = L.STATE / 'logs'
        logs.mkdir(parents=True)
        for i in range(15):
            (logs / f'launcher-20000101-{i:02}.jsonl').touch()
        journal = L.Journal()
        journal.event('mock')
        self.assertLessEqual(len(list(logs.glob('launcher-*.jsonl'))), 10)


if __name__ == '__main__':
    unittest.main()
