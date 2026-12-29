"""Synthetic-only assessment fixtures: observing must not become recovery."""

import json
import ntpath
import os
import posixpath
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from archive import assess_archive, import_managed_archive, inspect_archive
from archive import assessment
from archive.protocol import ASSESSMENT_BYTES, RequestError


class RecordedPathComparisonTests(unittest.TestCase):
    def test_windows_lexical_match_needs_no_source_access(self):
        with patch.object(ntpath, 'realpath', side_effect=AssertionError('no filesystem access')):
            self.assertTrue(assessment._paths_match(r'C:\Users\Runner\Source',
                            'c:/users/runner/source/', paths=ntpath))

    def test_windows_short_alias_uses_os_resolution_not_string_guessing(self):
        recorded = r'C:\Users\runneradmin\AppData\Local\Temp\source with spaces'
        alias = r'C:\Users\RUNNER~1\AppData\Local\Temp\source with spaces'
        with patch.object(ntpath, 'realpath', return_value=recorded) as resolve:
            self.assertTrue(assessment._paths_match(recorded, alias, paths=ntpath))
            resolve.assert_called_once_with(alias, strict=True)
        with patch.object(ntpath, 'realpath', return_value=r'C:\Users\someone-else\source'):
            self.assertFalse(assessment._paths_match(recorded, alias, paths=ntpath))

    def test_missing_or_inaccessible_windows_alias_is_not_a_match(self):
        for error in (FileNotFoundError(), PermissionError(), OSError(), ValueError(), RuntimeError()):
            with self.subTest(error=type(error).__name__), \
                    patch.object(ntpath, 'realpath', side_effect=error):
                self.assertFalse(assessment._paths_match(r'C:\Users\Runner\source',
                                 r'C:\Users\RUNNER~1\source', paths=ntpath))

    def test_posix_case_and_aliases_are_not_guessed(self):
        with patch.object(posixpath, 'realpath', side_effect=AssertionError('no fallback on POSIX')):
            self.assertFalse(assessment._paths_match('/archive/Source', '/archive/source', paths=posixpath))
            self.assertFalse(assessment._paths_match('/private/var/source', '/var/source', paths=posixpath))
            self.assertTrue(assessment._paths_match('/archive/source', '/archive/./source/', paths=posixpath))


class ArchiveAssessmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.source = self.root / 'source'
        self.source.mkdir()
        (self.source / 'chat.txt').write_bytes(
            (ROOT / 'tests/fixtures/parser/kakao_mobile_txt_ko_sample.txt').read_bytes())
        self.archive = self.root / 'archive'

    def create(self):
        return import_managed_archive(self.source, self.archive, reserve_bytes=0)

    def sql(self, statement):
        with closing(sqlite3.connect(self.archive / 'archive.sqlite')) as db:
            db.execute(statement)
            db.commit()

    def snapshot(self):
        # Include directory entries, file bytes and mtimes to catch sidecar/lock writes.
        return {str(p.relative_to(self.root)): (p.is_dir(), None if p.is_dir() else p.read_bytes(),
                                                p.stat().st_mtime_ns)
                for p in self.root.rglob('*')}

    def check(self, state, reason, **options):
        before = self.snapshot()
        result = assess_archive(self.archive, **options)
        self.assertEqual((result['state'], result['reason']), (state, reason))
        self.assertEqual(set(result), {'state', 'reason', 'archiveId', 'summary', 'provenance'})
        self.assertEqual(self.snapshot(), before)
        return result

    def test_ready_no_source_read_no_hash_or_writer_lock(self):
        manifest = self.create()
        with patch('archive.managed._hash_file', side_effect=AssertionError('no hashing')), \
                patch('archive.managed._writer_lock', side_effect=AssertionError('no writer lock')):
            result = self.check('ready', 'inspection_passed', expected_source=self.source,
                                expected_archive_id=manifest['archiveId'])
        self.assertEqual(result['summary'], {k: manifest[k] for k in
                         ('archiveId', 'messageCount', 'assetCount', 'fileCount')})
        self.assertEqual(result['provenance'], {'sourceMatches': True, 'destinationMatches': True})
        shutil.rmtree(self.source)
        self.check('ready', 'inspection_passed', expected_source=self.source)

    def test_moved_complete_identity_and_provenance(self):
        manifest = self.create()
        original = self.archive
        self.archive = self.root / 'moved'
        original.rename(self.archive)
        result = self.check('ready', 'inspection_passed', expected_source=self.root / 'other-source')
        self.assertEqual(result['provenance'], {'sourceMatches': False, 'destinationMatches': False})
        result = self.check('identity_mismatch', 'archive_id_mismatch', expected_archive_id='other',
                            expected_source=self.source)
        self.assertEqual(result['archiveId'], manifest['archiveId'])
        self.assertIsNone(result['summary'])
        self.assertIsNone(result['provenance'])
        self.assertEqual(inspect_archive(self.archive)['archiveId'], manifest['archiveId'])

    @unittest.skipUnless(os.name == 'nt', 'requires Windows short-path API')
    def test_actual_windows_short_source_alias_matches_recorded_long_path(self):
        import ctypes
        from ctypes import wintypes
        self.create()
        get_short = ctypes.WinDLL('kernel32', use_last_error=True).GetShortPathNameW
        get_short.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
        get_short.restype = wintypes.DWORD
        length = get_short(str(self.source), None, 0)
        if not length:
            self.skipTest('short-path names unavailable on host volume')
        buffer = ctypes.create_unicode_buffer(length)
        written = get_short(str(self.source), buffer, length)
        self.assertTrue(0 < written < length)
        alias = buffer.value
        if ntpath.normcase(alias) == ntpath.normcase(str(self.source)):
            self.skipTest('host volume does not generate a distinct 8.3 alias')
        result = self.check('ready', 'inspection_passed', expected_source=alias)
        self.assertTrue(result['provenance']['sourceMatches'])
        self.assertTrue(result['provenance']['destinationMatches'])

    def test_unavailable_and_non_archive_do_not_create_destination(self):
        self.check('location_unavailable', 'location_missing')
        self.archive.mkdir()
        self.check('unsupported', 'not_managed')
        self.archive.rmdir()
        self.archive.write_bytes(b'not a directory')
        self.check('location_unavailable', 'location_not_directory')

    def test_location_permissions_and_uncertain_io_are_not_corruption(self):
        self.archive.mkdir()
        with patch.object(Path, 'resolve', side_effect=PermissionError('private path')):
            result = assess_archive(self.archive)
        self.assertEqual(result['reason'], 'location_inaccessible')
        with patch.object(Path, 'resolve', side_effect=OSError('private diagnostic')):
            result = assess_archive(self.archive)
        self.assertEqual((result['state'], result['reason']), ('check_failed', 'io_error'))

    def test_schema_foreign_and_invalid_database(self):
        self.create()
        self.sql('PRAGMA user_version=999')
        self.check('unsupported', 'unsupported_schema')
        self.sql('PRAGMA user_version=3')
        self.sql('DROP TABLE managed_archive')
        self.check('unsupported', 'not_managed')
        (self.archive / 'archive.sqlite').write_bytes(b'not SQLite, private data')
        self.check('integrity_issue', 'invalid_database')

    def test_incomplete_is_observed_without_resuming_or_requiring_index(self):
        with patch('archive.managed._parse_transcript', side_effect=RuntimeError('synthetic failure')):
            with self.assertRaises(RuntimeError):
                self.create()
        self.assertFalse((self.archive / 'manifest.json').exists())
        result = self.check('incomplete', 'import_incomplete', expected_source=self.source)
        self.assertIsNotNone(result['archiveId'])
        self.assertIsNone(result['summary'])
        self.assertEqual(result['provenance'], {'sourceMatches': True, 'destinationMatches': True})
        self.archive.rename(self.root / 'unfinished-moved')
        self.archive = self.root / 'unfinished-moved'
        result = self.check('incomplete', 'import_incomplete', expected_source=self.source)
        self.assertFalse(result['provenance']['destinationMatches'])

    def test_manifest_missing_invalid_and_mismatch(self):
        self.create()
        manifest = self.archive / 'manifest.json'
        saved = manifest.read_bytes()
        manifest.unlink()
        self.check('integrity_issue', 'manifest_missing')
        manifest.write_bytes(b'invalid JSON')
        self.check('integrity_issue', 'manifest_mismatch')
        data = json.loads(saved)
        data['messageCount'] = 999
        manifest.write_text(json.dumps(data))
        self.check('integrity_issue', 'manifest_mismatch')

    def test_missing_or_wrong_size_original(self):
        self.create()
        original = self.archive / 'originals/chat.txt'
        original.write_bytes(b'short')
        self.check('integrity_issue', 'original_size_mismatch')
        original.unlink()
        self.check('integrity_issue', 'original_missing')

    def test_ready_is_not_a_full_hash_integrity_guarantee(self):
        self.create()
        original = self.archive / 'originals/chat.txt'
        original.write_bytes(b'x' * original.stat().st_size)
        self.check('ready', 'inspection_passed')
        with self.assertRaises(OSError):
            inspect_archive(self.archive, verify_files=True)

    def test_invalid_managed_metadata(self):
        self.create()
        self.sql("UPDATE managed_archive SET archive_id='invalid id'")
        self.check('integrity_issue', 'invalid_metadata')

    def test_nonempty_journal_and_wal_are_retained_not_recovered(self):
        self.create()
        for suffix in ('-journal', '-wal'):
            sidecar = self.archive / ('archive.sqlite' + suffix)
            sidecar.write_bytes(b'writer state')
            self.check('check_failed', 'archive_busy')
            sidecar.unlink()

    def test_invalid_index_metadata(self):
        self.create()
        self.sql("UPDATE managed_archive SET inventory_json='not JSON'")
        self.check('integrity_issue', 'invalid_metadata')

    def test_path_outside_originals_is_not_followed(self):
        self.create()
        self.sql("UPDATE import_files SET stored_relative_path='../source/chat.txt'")
        self.check('integrity_issue', 'unsafe_archive_path')

    def test_live_uncheckpointed_wal_is_not_read_as_ready(self):
        self.create()
        with closing(sqlite3.connect(self.archive / 'archive.sqlite')) as writer:
            writer.execute('PRAGMA journal_mode=WAL')
            writer.execute('UPDATE imports SET message_count=message_count+1')
            writer.commit()
            self.assertGreater((self.archive / 'archive.sqlite-wal').stat().st_size, 0)
            self.check('check_failed', 'archive_busy')

    def test_empty_sidecars_are_not_created_or_changed(self):
        self.create()
        for suffix in ('-journal', '-wal', '-shm'):
            (self.archive / ('archive.sqlite' + suffix)).write_bytes(b'')
        self.check('ready', 'inspection_passed')

    def test_concurrent_change_and_sqlite_errors_stay_uncertain(self):
        self.create()
        snapshot = assessment._snapshot
        calls = 0
        def changed(database):
            nonlocal calls
            calls += 1
            values = snapshot(database)
            return (*values[:-1], values[-1] + (calls > 1))
        with patch.object(assessment, '_snapshot', side_effect=changed):
            self.check('check_failed', 'archive_busy')
        with patch.object(assessment.sqlite3, 'connect', side_effect=sqlite3.OperationalError('private path')):
            self.check('check_failed', 'database_unavailable')
        with patch.object(assessment, '_observe', side_effect=RuntimeError('private data')):
            self.check('check_failed', 'unexpected_error')

    def test_symlink_database_is_not_followed(self):
        self.create()
        database = self.archive / 'archive.sqlite'
        saved = self.root / 'database.sqlite'
        database.rename(saved)
        try:
            database.symlink_to(saved)
        except OSError:
            self.skipTest('host does not permit symlinks')
        self.check('integrity_issue', 'unsafe_archive_path')

    def test_invalid_request_is_not_an_archive_observation(self):
        for options in ({'destination': 'relative'}, {'destination': str(self.archive), 'expected_source': 'relative'},
                        {'destination': str(self.archive), 'expected_archive_id': 'bad id'},
                        {'destination': str(self.archive), 'expected_archive_id': 123}):
            with self.assertRaises(RequestError):
                assess_archive(**options)

    def test_machine_cli_bounded_sanitized_observation_and_argument_failure(self):
        self.create()
        before = self.snapshot()
        command = [sys.executable, '-m', 'archive', '--machine', 'assess', str(self.archive)]
        env = {**os.environ, 'PYTHONPATH': str(ROOT / 'src')}
        completed = subprocess.run(command + ['--expected-source', str(self.source)], env=env, capture_output=True)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stderr, b'')
        self.assertLessEqual(len(completed.stdout), ASSESSMENT_BYTES)
        self.assertEqual(completed.stdout.count(b'\n'), 1)
        result = json.loads(completed.stdout)
        self.assertEqual(result['command'], 'assess')
        self.assertEqual(result['result']['state'], 'ready')
        self.assertNotIn(str(self.root), completed.stdout.decode())
        self.assertEqual(self.snapshot(), before)
        failed = subprocess.run(command + ['--expected-source', 'relative'], env=env, capture_output=True)
        self.assertEqual(failed.returncode, 1)
        self.assertEqual(json.loads(failed.stdout)['error'], {'code': 'invalid_arguments'})
