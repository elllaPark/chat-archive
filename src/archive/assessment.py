"""Observe archive availability without creating, recovering or modifying files."""

import ntpath
import os
import re
import sqlite3
import stat
from contextlib import closing
from pathlib import Path

from .filesystem import is_link
from .managed import ArchiveInspectionError, _inspect_connection, _managed_identity
from .protocol import RequestError

SUMMARY_KEYS = ('archiveId', 'messageCount', 'assetCount', 'fileCount')
_ID = re.compile(r'[A-Za-z0-9_-]{1,128}\Z')


def _result(state, reason, archive_id=None, summary=None, provenance=None):
    return dict(state=state, reason=reason, archiveId=archive_id,
                summary=summary, provenance=provenance)


def _absolute(value):
    if not isinstance(value, (str, Path)) or '\0' in str(value) or not Path(value).is_absolute():
        raise RequestError('invalid_arguments')
    return Path(value)


def _paths_match(recorded, expected, *, paths=os.path):
    """Compare recorded paths, resolving existing Windows 8.3 aliases if needed.

    Canonical matches work even after the source is removed. Only a Windows
    mismatch queries directory metadata; source file contents are never opened.
    Unresolvable aliases remain unmatched rather than guessing their long names.
    """
    def key(value):
        return paths.normcase(paths.normpath(str(value)))
    if key(recorded) == key(expected):
        return True
    if paths is not ntpath:
        return False
    try:
        return key(recorded) == key(paths.realpath(str(expected), strict=True))
    except (OSError, ValueError, RuntimeError):
        return False


def _snapshot(database):
    """Immutable SQLite must not read past a live WAL or rollback journal.

    No lock is created. Rechecking catches ordinary concurrent writers, but is
    not protection against an adversary deliberately replacing files mid-check.
    """
    info = database.lstat()
    if is_link(info) or not stat.S_ISREG(info.st_mode):
        raise ArchiveInspectionError('integrity_issue', 'unsafe_archive_path',
                                     'Archive database is not a regular file')
    for suffix in ('-wal', '-journal'):
        try:
            sidecar = database.with_name(database.name + suffix).lstat()
        except FileNotFoundError:
            continue
        if is_link(sidecar) or not stat.S_ISREG(sidecar.st_mode) or sidecar.st_size:
            raise ArchiveInspectionError('check_failed', 'archive_busy',
                                         'Archive has uncheckpointed writer state')
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def _observe(root, expected_id, expected_source):
    database = root / 'archive.sqlite'
    try:
        before = _snapshot(database)
    except FileNotFoundError:
        return _result('unsupported', 'not_managed')
    # immutable=1 prevents WAL/SHM creation and rollback recovery writes. Only
    # use it after rejecting nonempty journals, and recheck after closing SQLite.
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro&immutable=1', uri=True)) as connection:
        connection.row_factory = sqlite3.Row
        connection.execute('PRAGMA query_only=ON')
        metadata, job = _managed_identity(connection)
        archive_id = metadata['archive_id']
        if not isinstance(archive_id, str) or not _ID.fullmatch(archive_id):
            raise ArchiveInspectionError('integrity_issue', 'invalid_metadata', 'Invalid archive identity')
        if any(not isinstance(job[key], str) or '\0' in job[key] or not Path(job[key]).is_absolute()
               for key in ('source_root', 'destination_root')):
            raise ArchiveInspectionError('integrity_issue', 'invalid_metadata', 'Invalid recorded roots')
        provenance = None
        if expected_source is not None:
            # Node can retain Windows short names that Python resolved on import.
            # Path evidence still is not unique proof of a controller attempt.
            provenance = {
                'sourceMatches': _paths_match(job['source_root'], expected_source),
                'destinationMatches': _paths_match(job['destination_root'], root),
            }
        if job['state'] != 'completed':
            result = _result('incomplete', 'import_incomplete', archive_id, provenance=provenance)
        else:
            manifest = _inspect_connection(connection, root)
            summary = {key: manifest[key] for key in SUMMARY_KEYS}
            if any(type(summary[key]) is not int or not 0 <= summary[key] <= 2**53 - 1
                   for key in SUMMARY_KEYS[1:]):
                raise ArchiveInspectionError('integrity_issue', 'invalid_metadata', 'Invalid archive counts')
            result = _result('ready', 'inspection_passed', archive_id, summary, provenance)
        if expected_id is not None and archive_id != expected_id:
            result = _result('identity_mismatch', 'archive_id_mismatch', archive_id)
    if _snapshot(database) != before:
        return _result('check_failed', 'archive_busy')
    return result


def assess_archive(destination, *, expected_archive_id=None, expected_source=None):
    """Return sanitized observations, never permission to resume or register.

    Expected paths are supplied by trusted main-process code. Source contents are
    never read. Invalid requests raise; unavailable or unhealthy archives return
    data so the UI can later retain the association and explain the next action.
    """
    destination = _absolute(destination)
    if expected_source is not None:
        expected_source = _absolute(expected_source)
    if expected_archive_id is not None and (not isinstance(expected_archive_id, str) or
                                          not _ID.fullmatch(expected_archive_id)):
        raise RequestError('invalid_arguments')
    try:
        root = destination.resolve(strict=True)
        if not stat.S_ISDIR(root.stat().st_mode):
            return _result('location_unavailable', 'location_not_directory')
    except FileNotFoundError:
        return _result('location_unavailable', 'location_missing')
    except PermissionError:
        return _result('location_unavailable', 'location_inaccessible')
    except (OSError, RuntimeError):
        return _result('check_failed', 'io_error')
    try:
        return _observe(root, expected_archive_id, expected_source)
    except ArchiveInspectionError as exc:
        return _result(exc.state, exc.reason)
    except sqlite3.Error as exc:
        # Use SQLite's numeric error codes, never localized exception strings.
        code = getattr(exc, 'sqlite_errorcode', 0) & 0xff
        if code in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
            return _result('integrity_issue', 'invalid_database')
        if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            return _result('check_failed', 'archive_busy')
        return _result('check_failed', 'database_unavailable')
    except OSError:
        return _result('check_failed', 'io_error')
    except Exception:
        # Unexpected conventions remain visible without leaking private metadata.
        return _result('check_failed', 'unexpected_error')
