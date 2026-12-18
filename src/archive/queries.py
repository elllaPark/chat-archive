"""Read-only, bounded message access; list previews never replace stored bodies."""

import base64
import binascii
import json
from contextlib import contextmanager
from pathlib import Path

from .managed import _connect, inspect_archive
from .protocol import (CHUNK_BYTES, PAGE_BYTES, PREVIEW_BYTES, RequestError,
                       response_size)

CURSOR_BYTES = 2048


def _cursor(kind, archive, indexed, message, offset=None):
    data = {'v': 1, 'kind': kind, 'archive': archive, 'index': indexed, 'id': message}
    if offset is not None:
        data['offset'] = offset
    return base64.urlsafe_b64encode(json.dumps(data, separators=(',', ':')).encode()).decode().rstrip('=')


def _decode(token, kind, archive, indexed):
    """Cursors are scoped positions, not credentials or executable SQL."""
    if not isinstance(token, str) or not 0 < len(token) <= CURSOR_BYTES:
        raise RequestError('invalid_cursor')
    try:
        raw = base64.b64decode(token + '=' * (-len(token) % 4), altchars=b'-_', validate=True)
        data = json.loads(raw)
        keys = {'v', 'kind', 'archive', 'index', 'id'} | ({'offset'} if kind == 'body' else set())
        if not isinstance(data, dict) or set(data) != keys or type(data['v']) is not int or data['v'] != 1:
            raise ValueError()
        if data['kind'] != kind or data['archive'] != archive or data['index'] != indexed:
            raise ValueError()
        if type(data['id']) is not int or not 0 < data['id'] <= 2**63 - 1:
            raise ValueError()
        if kind == 'body' and (type(data['offset']) is not int or not 0 <= data['offset'] <= 2**63 - 1):
            raise ValueError()
        if _cursor(kind, archive, indexed, data['id'], data.get('offset')) != token:
            raise ValueError()
        return data
    except (ValueError, TypeError, KeyError, UnicodeError, binascii.Error):
        raise RequestError('invalid_cursor') from None


@contextmanager
def _archive(destination):
    # Reuse readiness/manifest/original-size checks, never migrate a reader DB.
    root = Path(destination).expanduser().resolve(strict=True)
    manifest = inspect_archive(root)
    connection = _connect(root / 'archive.sqlite', readonly=True)
    try:
        connection.execute('PRAGMA query_only=ON')
        connection.execute('BEGIN')
        if connection.execute('PRAGMA encoding').fetchone()[0] != 'UTF-8':
            raise RequestError('unsupported_database_encoding')
        row = connection.execute('SELECT archive_id,indexed_import_id,indexed_at,job_id '
                                 'FROM managed_archive WHERE singleton=1').fetchone()
        job = connection.execute('SELECT state FROM import_jobs WHERE id=?', (row['job_id'],)).fetchone()
        if (row['archive_id'] != manifest['archiveId'] or row['indexed_at'] != manifest['indexedAt']
                or job is None or job['state'] != 'completed'):
            raise RequestError('archive_changed')
        yield connection, manifest['archiveId'], row['indexed_import_id']
    finally:
        connection.close()


def _text(connection, message, column, cap, *, nullable=False):
    # blobopen also works for TEXT and bounds Python allocation, including NULs.
    kind = connection.execute(f'SELECT typeof({column}) FROM messages WHERE id=?', (message,)).fetchone()[0]
    if nullable and kind == 'null':
        return None
    if kind != 'text':
        raise RequestError('invalid_message_metadata')
    with connection.blobopen('messages', column, message, readonly=True) as blob:
        if len(blob) > cap:
            raise RequestError('message_metadata_too_large')
        return blob.read(cap).decode('utf-8')


def _body(connection, message, offset, cap):
    """Read at most one bounded fragment, preserving UTF-8 code-point boundaries."""
    kind = connection.execute('SELECT typeof(content) FROM messages WHERE id=?', (message,)).fetchone()[0]
    if kind != 'text':
        raise RequestError('invalid_message_body')
    with connection.blobopen('messages', 'content', message, readonly=True) as blob:
        total = len(blob)
        if offset > total:
            raise RequestError('invalid_cursor')
        blob.seek(offset)
        data = blob.read(cap)
        if data and data[0] & 0xC0 == 0x80:
            raise RequestError('invalid_cursor')
        try:
            text = data.decode('utf-8')
        except UnicodeDecodeError as exc:
            # Only a partial final code point is allowed; corrupt text is not replaced.
            if exc.reason != 'unexpected end of data' or offset + len(data) == total:
                raise RequestError('invalid_message_body') from None
            data = data[:exc.start]
            text = data.decode('utf-8')
        return text, total, offset + len(data)


def message_page(destination, *, cursor=None, limit=100):
    if type(limit) is not int or not 1 <= limit <= 500:
        raise RequestError('invalid_limit')
    with _archive(destination) as (connection, archive, indexed):
        params = [indexed]
        condition = ''
        if cursor is not None:
            previous = _decode(cursor, 'page', archive, indexed)['id']
            found = connection.execute('SELECT id FROM messages WHERE id=? AND import_id=?',
                                       (previous, indexed)).fetchone()
            if found is None:
                raise RequestError('invalid_cursor')
            timestamp = _text(connection, previous, 'timestamp', 128, nullable=True)
            if timestamp is None:
                condition = ' AND timestamp IS NULL AND id>?'
                params.append(previous)
            else:
                condition = ' AND (timestamp IS NULL OR timestamp>? OR (timestamp=? AND id>?))'
                params.extend((timestamp, timestamp, previous))
        # Fetch IDs only; even a multi-gigabyte body must not be selected wholesale.
        rows = connection.execute('SELECT id FROM messages WHERE import_id=?' + condition +
                                  ' ORDER BY timestamp IS NULL,timestamp,id LIMIT ?', (*params, limit + 1))
        ids = [row[0] for row in rows]
        result = {'archiveId': archive, 'messages': [], 'nextCursor': None}
        for position, message in enumerate(ids[:limit]):
            text, total, end = _body(connection, message, 0, PREVIEW_BYTES)
            item = {'id': message, 'timestamp': _text(connection, message, 'timestamp', 128, nullable=True),
                    'sender': _text(connection, message, 'sender', 4096, nullable=True),
                    'type': _text(connection, message, 'type', 64), 'content': text,
                    'contentTruncated': end < total, 'contentByteLength': total}
            next_cursor = _cursor('page', archive, indexed, message) if position + 1 < len(ids) else None
            candidate = {**result, 'messages': result['messages'] + [item], 'nextCursor': next_cursor}
            if response_size('messages', candidate) > PAGE_BYTES:
                # The previous page cursor already points past only appended rows.
                if not result['messages']:
                    raise RequestError('message_metadata_too_large')
                break
            result = candidate
        return result


def message_body(destination, message_id, *, cursor=None):
    if type(message_id) is not int or not 0 < message_id <= 2**63 - 1:
        raise RequestError('invalid_message_id')
    with _archive(destination) as (connection, archive, indexed):
        if connection.execute('SELECT 1 FROM messages WHERE id=? AND import_id=?',
                              (message_id, indexed)).fetchone() is None:
            raise RequestError('message_not_found')
        offset = 0
        if cursor is not None:
            data = _decode(cursor, 'body', archive, indexed)
            if data['id'] != message_id:
                raise RequestError('invalid_cursor')
            offset = data['offset']
        text, total, end = _body(connection, message_id, offset, CHUNK_BYTES)
        return {'archiveId': archive, 'messageId': message_id, 'content': text,
                'contentByteLength': total, 'complete': end == total,
                'nextCursor': None if end == total else _cursor('body', archive, indexed, message_id, end)}
