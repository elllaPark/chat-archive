import base64
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import tracemalloc
import unittest
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from archive.managed import import_managed_archive, _manifest
from archive.queries import message_page, message_body
from archive.protocol import (RequestError, PAGE_BYTES, BODY_RESPONSE_BYTES, encode,
                              envelope, response_size)


class ArchiveQueryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        source = self.root / 'source'
        source.mkdir()
        (source / 'chat.txt').write_bytes((ROOT / 'tests/fixtures/parser/kakao_mobile_txt_ko_sample.txt').read_bytes())
        self.archive = self.root / 'archive'
        self.manifest = import_managed_archive(source, self.archive, reserve_bytes=0)

    def populate(self, rows):
        # Synthetic completed fixture: adjust its manifest consistently, never real data.
        with closing(sqlite3.connect(self.archive / 'archive.sqlite')) as db:
            db.row_factory = sqlite3.Row
            db.execute('DELETE FROM messages')
            indexed = db.execute('SELECT indexed_import_id FROM managed_archive').fetchone()[0]
            for i, (timestamp, content) in enumerate(rows, 1):
                db.execute('INSERT INTO messages(id,import_id,local_id,timestamp,sender,type,content,metadata_json) '
                           'VALUES (?,?,?,?,?,?,?,?)', (i, indexed, str(i), timestamp, 'sender', 'text', content, '{}'))
            db.execute('UPDATE imports SET message_count=? WHERE id=?', (len(rows), indexed))
            db.commit()
            self.manifest = _manifest(db)
        (self.archive / 'manifest.json').write_text(json.dumps(self.manifest), encoding='utf-8')

    def cli(self, *args):
        return subprocess.run([sys.executable, '-m', 'archive', '--machine', *args],
                              cwd=ROOT / 'src', env={**os.environ, 'PYTHONPATH': str(ROOT / 'src')},
                              capture_output=True)

    def test_keyset_equal_and_null_timestamps_no_omissions(self):
        self.populate([(None, 'a'), ('2026-01-02 10:00', 'b'), ('2026-01-01 10:00', 'c'),
                       ('2026-01-01 10:00', 'd'), (None, 'e')])
        cursor, ids = None, []
        while True:
            page = message_page(self.archive, cursor=cursor, limit=2)
            ids.extend(m['id'] for m in page['messages'])
            cursor = page['nextCursor']
            if cursor is None:
                break
        self.assertEqual(ids, [3, 4, 2, 1, 5])

    def test_empty_and_invalid_limit(self):
        self.populate([])
        self.assertEqual(message_page(self.archive)['messages'], [])
        self.assertIsNone(message_page(self.archive)['nextCursor'])
        for limit in (0, 501, True, '100'):
            with self.assertRaises(RequestError):
                message_page(self.archive, limit=limit)

    def test_preview_and_chunk_reassembly_preserve_utf8_and_nul(self):
        text = ('한글😀e\u0301\u200d\n\r\t\x00' * 10000) + '끝'
        self.populate([(None, text)])
        preview = message_page(self.archive)['messages'][0]
        self.assertTrue(preview['contentTruncated'])
        self.assertEqual(preview['contentByteLength'], len(text.encode()))
        self.assertLessEqual(len(preview['content'].encode()), 16384)
        cursor, parts = None, []
        while True:
            result = message_body(self.archive, 1, cursor=cursor)
            self.assertLessEqual(len(result['content'].encode()), 65536)
            self.assertLessEqual(response_size('body', result), BODY_RESPONSE_BYTES)
            parts.append(result['content'])
            cursor = result['nextCursor']
            if result['complete']:
                self.assertIsNone(cursor)
                break
        self.assertEqual(''.join(parts), text)

    def test_byte_budget_includes_json_escaping_and_cursor(self):
        self.populate([(None, '\x00' * 20000)] * 15)
        first = message_page(self.archive, limit=100)
        self.assertGreater(len(first['messages']), 0)
        self.assertLess(len(first['messages']), 15)
        self.assertLessEqual(response_size('messages', first), PAGE_BYTES)
        rest = message_page(self.archive, cursor=first['nextCursor'])
        self.assertEqual([m['id'] for m in first['messages'] + rest['messages']], list(range(1, 16)))

    def test_cursor_kind_scope_range_and_boundary_validation(self):
        self.populate([(None, '😀' * 40000), (None, 'other')])
        page_cursor = message_page(self.archive, limit=1)['nextCursor']
        body_cursor = message_body(self.archive, 1)['nextCursor']
        for token in ('bad!', 'a' * 2049, body_cursor):
            with self.assertRaises(RequestError):
                message_page(self.archive, cursor=token)
        with self.assertRaises(RequestError):
            message_body(self.archive, 1, cursor=page_cursor)
        with self.assertRaises(RequestError):
            message_body(self.archive, 2, cursor=body_cursor)
        data = json.loads(base64.urlsafe_b64decode(body_cursor + '=' * (-len(body_cursor) % 4)))
        for key, value in [('offset', 1), ('offset', 99999999), ('archive', 'wrong'), ('index', 9999), ('v', 2)]:
            changed = {**data, key: value}
            token = base64.urlsafe_b64encode(json.dumps(changed, separators=(',', ':')).encode()).decode().rstrip('=')
            with self.assertRaises(RequestError):
                message_body(self.archive, 1, cursor=token)
        with self.assertRaises(RequestError):
            message_body(self.archive, 999)

    def test_queries_leave_all_archive_bytes_unchanged(self):
        before = {p.relative_to(self.archive): p.read_bytes() for p in self.archive.rglob('*') if p.is_file()}
        message_page(self.archive)
        message_body(self.archive, 1)
        after = {p.relative_to(self.archive): p.read_bytes() for p in self.archive.rglob('*') if p.is_file()}
        self.assertEqual(before, after)

    def test_large_body_does_not_become_a_large_python_allocation(self):
        self.populate([(None, 'a' * (8 * 1024 * 1024))])
        tracemalloc.start()
        try:
            page = message_page(self.archive)
            message_body(self.archive, 1)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertTrue(page['messages'][0]['contentTruncated'])
        self.assertLess(peak, 2 * 1024 * 1024)

    def test_oversized_metadata_is_not_silently_skipped(self):
        with closing(sqlite3.connect(self.archive / 'archive.sqlite')) as db:
            db.execute('UPDATE messages SET sender=? WHERE id=1', ('x' * 4097,))
            db.commit()
        with self.assertRaisesRegex(RequestError, 'metadata_too_large'):
            message_page(self.archive)

    def test_incomplete_or_corrupt_archive_is_rejected(self):
        path = self.archive / 'manifest.json'
        path.write_text('{}')
        with self.assertRaises(ValueError):
            message_page(self.archive)

    def test_failed_job_and_future_schema_are_rejected_readonly(self):
        database = self.archive / 'archive.sqlite'
        with closing(sqlite3.connect(database)) as db:
            db.execute("UPDATE import_jobs SET state='failed'")
            db.commit()
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            message_page(self.archive)
        with closing(sqlite3.connect(database)) as db:
            db.execute('PRAGMA user_version=999')
        with self.assertRaisesRegex(ValueError, 'Unsupported'):
            message_body(self.archive, 1)
        with closing(sqlite3.connect(database)) as db:
            self.assertEqual(db.execute('PRAGMA user_version').fetchone()[0], 999)

    def test_machine_cli_success_failure_and_no_private_stderr(self):
        result = self.cli('messages', str(self.archive), '--limit', '1')
        self.assertEqual(result.returncode, 0, result.stderr)
        payload = json.loads(result.stdout)
        self.assertEqual(payload['protocolVersion'], 1)
        self.assertEqual(len(payload['result']['messages']), 1)
        self.assertEqual(result.stdout.count(b'\n'), 1)
        for args in [('body', str(self.archive), '1'), ('inspect', str(self.archive)), ('runtime',)]:
            result = self.cli(*args)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)['status'], 'completed')
        for args in [('inspect', str(self.root / 'PRIVATE_MISSING')), ('messages', str(self.archive), '--limit', 'oops')]:
            result = self.cli(*args)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(json.loads(result.stdout)['status'], 'failed')
            self.assertNotIn(b'PRIVATE_MISSING', result.stdout)
            self.assertEqual(result.stderr, b'')

    def test_exact_preview_boundary_and_empty_body(self):
        self.populate([(None, 'a' * 16384), (None, '')])
        self.assertTrue(all(not m['contentTruncated'] for m in message_page(self.archive)['messages']))
        body = message_body(self.archive, 2)
        self.assertEqual(body['content'], '')
        self.assertTrue(body['complete'])

    def test_worst_case_body_escaping_and_nullable_sender(self):
        self.populate([(None, '\x00' * 65537)])
        with closing(sqlite3.connect(self.archive / 'archive.sqlite')) as db:
            db.execute('UPDATE messages SET sender=NULL')
            db.commit()
        self.assertIsNone(message_page(self.archive)['messages'][0]['sender'])
        result = message_body(self.archive, 1)
        self.assertEqual(len(result['content']), 65536)
        self.assertFalse(result['complete'])
        self.assertLessEqual(response_size('body', result), BODY_RESPONSE_BYTES)
        self.assertEqual(message_body(self.archive, 1, cursor=result['nextCursor'])['content'], '\x00')
