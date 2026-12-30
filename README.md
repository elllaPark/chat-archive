# Chat Archive

A local desktop app for archiving exported KakaoTalk chat data.

The goal of this project is to move old KakaoTalk chat history, photos, and videos out of the phone app while keeping the conversation readable in a familiar chatroom-style interface. Python parses TXT/CSV exports into a managed SQLite archive with verified original files; Electron displays bounded chat pages.

## Current Status

This is an early-stage personal archive app.

Working pieces:

- Electron desktop app shell
- KakaoTalk-style chat UI
- Native folder picker for adding an archive
- Python parser for KakaoTalk `.txt` exports
- Separate archive storage selected through native folder dialogs
- Basic time-of-day and season metadata on parsed messages
- Managed SQLite storage connected to the sandboxed chat reader
- Persistent registration, explicit failed-import retry and non-destructive forget
- Automated Python regression and Node adapter tests

Not finished yet:

- Reliable drag-and-drop folder import
- Photo/video file matching and rendering
- Full search
- Analysis dashboard

## Project Structure

```text
src/
  electron/
    main.js        # Electron main process, IPC, archive indexing
    preload.js     # Safe APIs exposed to the renderer
  parser/
    chatParse.py   # Compatibility facade for the parser pipeline
    detector.py    # Format detection from file/signature samples
    preprocessor.py
    registry.py
    parsers/       # Format-specific parser implementations
    main.py        # CLI wrapper for the parser
  renderer/
    index.html     # Main app UI
    handleArchive.js
    dropDownSearch.js
    chat.css
    style.css
    img/           # UI icons
local-data/        # Ignored local/private imports and generated files
```

## Requirements

- Node.js 24+ (the development/CI baseline is Node 24; see `.nvmrc`)
- npm
- Python 3.12+ (development runtime; standalone bundling is pending)

## Setup

Install dependencies:

```bash
npm ci --ignore-scripts
npm run setup:electron
```

If using nvm, run `nvm use` first. Otherwise select a Node 24 installation before
running npm. No system-wide Node upgrade is performed by this repository.

Electron 45.8.2 is pinned in package.json/lockfile. Electron 42+ downloads its
binary lazily, so installation no longer depends on an npm postinstall hook.
The explicit setup command downloads the locked version ahead of launching or
running GUI tests; repeat it if the app bundle is missing:

```bash
npm run setup:electron
```

The normal Electron CLI can also download the binary on first use. Retain
standard TLS and checksum verification; do not disable verification to repair
an installation failure.

## Run The App

```bash
npm start
```

## Run The Parser Manually

```bash
python3 src/parser/main.py <input.txt> <output.json>
```

Example:

```bash
python3 src/parser/main.py local-data/imports/chat.txt /private/tmp/chat-output.json
```

To inspect parser metadata while debugging detection or unknown formats:

```bash
python3 src/parser/main.py local-data/imports/chat.txt /private/tmp/chat-output.json --include-metadata
```

## Parser Flow

The parser is organized as a small pipeline:

```text
KakaoTalk export file
  -> preprocessor
  -> detector
  -> parser registry
  -> format-specific parser
  -> normalizer
  -> validator
  -> JSON exporter
```

The default CLI output remains compatible with the renderer: it writes a list of message objects. The richer parser result is available with `--include-metadata` and includes detection details, parser used, parse status, warnings, and sample lines for unknown formats.

To add a new KakaoTalk export parser:

1. Add a format signature to `src/parser/detector.py`.
2. Add a parser class under `src/parser/parsers/`.
3. Register the parser in `src/parser/registry.py`.
4. Add a sanitized fixture and parser tests under `tests/`.

## Parsed Message Format

The parser currently outputs messages like:

```json
{
  "timestamp": "2024-06-09 22:04",
  "sender": "mmm",
  "content": "message text",
  "time_of_day": "night",
  "season": "summer"
}
```

## Privacy Notes

This project is designed for private chat history and media.

Do not commit:

- KakaoTalk `.txt` exports
- Photos or videos
- Generated parser JSON
- Electron archive cache files
- Anything in `local-data/`

The `.gitignore` is set up to keep local/private archive data out of Git.

## Development Notes

Archive import flow:

1. The renderer calls `window.archivesAPI.add()` without filesystem paths.
2. Main selects the source and a storage parent, then confirms a separate UUID-named destination.
3. A pending record is saved before the Python managed importer starts.
4. Only independently inspected completed archives are registered as ready.
5. The sandboxed renderer reads one bounded page at a time through archive-ID-based IPC.

The local registry is `<userData>/archive-registry.json`. Original files, SQLite
and the manifest live in the chosen archive folder. Failed attempts remain in
the list with Retry; a backend-complete import can be registered on retry after
a local registry write failure. Restart reopens the latest registered archive
without its source. Moving incomplete imports is unsupported. Existing
`config.json` and caches are preserved and listed as reimport-required; they are
not treated as verified backups. Forget removes only a registration.

Known technical issues:

- Drag/drop, relocation, search/date navigation, detailed progress and cooperative cancellation remain pending.
- Media messages such as `Photo` and `Video` are not linked to actual files yet.
- Blank lines inside mobile `.txt` multiline messages are not preserved yet.

## Safe Import Journal (In Progress)

`src/archive/database.py` adds a durable import journal to an existing version 1
archive database. `ImportJournal(connection)` migrates it to database version 3
without rewriting legacy import rows. Use a dedicated SQLite connection because
journal operations commit each checkpoint independently.

Jobs track running/paused/failed/completed states; files track
pending/copying/verified/failed states. Verified file records require equal sizes
and matching SHA-256 evidence. The journal stores checkpoints; `copy_import`
performs file copying and hashing. The picker workflow now uses managed import.

Run parser, importer, and journal tests with `python3 -m unittest discover`.

`archive.build_inventory(source, destination)` performs read-only discovery,
classifies transcript samples, checks overlapping paths and available capacity,
and returns file snapshots and warnings. `archive.prepare_import(journal, job_id,
source, destination)` also registers the full inventory atomically in an existing
journal. Neither API copies files or creates the destination folder. The default
space reserve is 64 MiB and can be overridden with `reserve_bytes`.

`archive.copy_import(journal, job_id)` copies a prepared inventory, verifies
SHA-256 and size, and checkpoints each verified file. Re-running it rechecks
completed files and retries interrupted files. Different existing bytes are
never overwritten. The storage adapter uses native locks and no-replace
publication without requiring hard links. Copy success leaves the job running until the
manifest/finalization step described below. The desktop workflow runs that full managed import path.

## Managed Archive Import

From the repository root, import an export folder into a separate archive folder:

```bash
PYTHONPATH=src python3 -m archive import /path/to/export /path/to/archive
```

This creates `archive.sqlite`, preserves transcript and attachment files under
`originals/`, parses verified transcript copies, and writes `manifest.json` before
marking the import completed. The whole process holds one destination writer lock.
The destination must be new/empty or an archive previously created by this command.
Existing source-only databases are rejected rather than automatically replaced.

Retry an interrupted import using its recorded source folder:

```bash
PYTHONPATH=src python3 -m archive resume /path/to/archive
```

Copies are reverified, and a committed index is reused without inserting duplicate
messages. A recognized transcript that fails parsing blocks completion while
retaining verified originals. Unsupported text is preserved with warnings;
partial parser results retain system messages and missing-field information.

Reopen a completed archive without the original export folder, including after
moving the complete archive directory:

```bash
PYTHONPATH=src python3 -m archive inspect /path/to/archive --verify-files
```

Inspection opens SQLite read-only and requires both a completed job and a matching
manifest. `--verify-files` checks full SHA-256 hashes; without it, inspection checks
stored file existence and sizes. The Python equivalents are
`archive.import_managed_archive(source, destination)` and
`archive.inspect_archive(destination, verify_files=True)`.

SQLite v3 persists managed archive identity, the original inventory and warnings,
and the index checkpoint. Stored message/asset file references are relative to the
archive. Multi-file local message IDs are namespaced while raw text and parser
metadata are retained. Media-to-message matching, thumbnail generation, UI wiring,
and application bundling are still pending.

## Portable Storage

`src/archive/filesystem.py` separates OS-specific locking and file publication:

- Windows uses a nonblocking msvcrt byte-range lock and non-replacing rename.
- macOS/Linux use flock and native exclusive rename when supported.
- Volumes that reject exclusive rename use an O_EXCL-created destination plus a
  retained verified payload and ownership journal. Incomplete files never count
  as verified; restart extends only an owned, matching prefix, then hashes again.
- Unrelated existing files are preserved. A conflict, missing ownership evidence,
  or changed partial file stops recovery instead of guessing what to overwrite.
- Marked copy staging is cleaned on retry; unowned legacy temporaries and unknown
  entries are retained. Recovery control directories live outside `originals/`.

The selected volume is probed before importing. File fsync and hash verification
remain required. If directory syncing is unavailable, the manifest records
`directory_sync_unavailable_power_loss_durability_limited`; this explicitly limits
power-loss durability rather than guaranteeing persistence on every device.

New inventories encode Windows-invalid names (for example `15:10.txt` becomes
`15%3A10.txt`) and disambiguate case/Unicode collisions deterministically. Original
names/paths remain in SQLite; transcript extensions are preserved for detection.
Existing archived paths are not rewritten automatically. Older archives with
incompatible filenames may need reimporting before moving to Windows/exFAT.

PowerShell can run the CLI with:

```powershell
$env:PYTHONPATH = "src"
python -m archive import "C:/Exports/Chat" "D:/ChatArchive"
```

Validation status: the macOS suite passes, including simulated unavailable rename,
copy/process interruption, DB/manifest recovery, and Windows adapter dispatch.
`.github/workflows/archive-tests.yml` adds native Windows/macOS/Linux runs on
Python 3.12/3.13, but those remote jobs have not run as part of this local task.
Actual exFAT disk-image creation was blocked by host permissions, so real exFAT
and native Windows validation remain outstanding. An extremely narrow fallback
crash between exclusive destination creation and ownership checkpointing retains
the conflict for manual resolution. Network shares, volume identity checks,
path-length handling and sudden power-loss testing remain follow-up work.

## License

ISC
## Electron Backend Bridge (Development)

The main-process adapter in `src/electron/archiveService.js` now launches the
managed Python backend without a shell. Scoped preload/IPC and a main-owned
registry connect it to the picker and chat reader. Renderer Node integration is
disabled, sandbox/context isolation are enabled, arbitrary readJson/path IPC is
removed, and external navigation/window opening is blocked.

Use Python 3.12+ and Node 24+. `CHAT_ARCHIVE_PYTHON` can select a trusted Python
executable (one executable path, not a shell command). Defaults are `python3` on
macOS/Linux and `python` on Windows. The adapter sets its own working directory,
module path and UTF-8 environment and checks the runtime before archive work.
Bundled Python/release packaging is still pending; this is a development setup.

```bash
python3 -m unittest discover
npm test
PYTHONPATH=src python3 -m archive --machine runtime
PYTHONPATH=src python3 -m archive --machine messages /absolute/archive --limit 100
PYTHONPATH=src python3 -m archive --machine body /absolute/archive 1
```

On PowerShell, set `$env:PYTHONPATH = "src"` and use `python` instead of the
inline POSIX environment assignment. Existing manual import/resume/inspect CLI
commands retain their default output. Machine mode must precede the subcommand.

Protocol v1 returns one UTF-8 JSON line with `protocolVersion`, `command`,
`status`, and `result` or a sanitized `error.code`. Errors exit nonzero; private
paths, tracebacks and parser diagnostics are not forwarded by the adapter.
Import/resume responses are independently inspected before adapter success.
Read requests have a 30-second timeout; long imports are not artificially timed
out. Cooperative cancellation, progress and app-close behavior are later work.

Message pages default to 100 records (maximum 500) and at most 1 MiB including
the serialized envelope/newline. Bodies in a page are previews of up to 16 KiB
UTF-8 bytes, with `contentTruncated` and full `contentByteLength`. Original text
is unchanged in SQLite and the copied export. Full bodies are retrieved on
demand in up to 64 KiB UTF-8-safe chunks; escaped JSON body responses are capped
at 512 KiB. Use `--cursor` with the returned `nextCursor` to continue either
query. Page/body cursors are separate, archive-bound positions, not permissions.
Messages sort by timestamp then database ID, with missing timestamps last.
Raw parser metadata is intentionally excluded; oversized scalar metadata fails
explicitly instead of silently dropping a message. Body reads use readonly
SQLite blob handles to avoid loading a whole long message into Python memory.

The adapter must only be called by trusted main-process code with approved
absolute paths. It does not authorize renderer-supplied paths. The reader shows
one 100-message page and one 64 KiB body chunk at a time, with at most 128 prior
cursors retained and a First action to return to the beginning. Sender/body text
is inserted as text, not HTML. Long previews are visually capped with explicit
full-message access. There is no inferred current-user identity or inline media
playback yet.
Queries still run the existing archive inspection, whose inventory/manifest
memory and I/O costs are not eliminated by paged message reads. No measured
20 GB performance or new native Windows/exFAT validation is claimed here.

## Archive Availability And Read-Only Assessment

The trusted main-process service now provides
`service.assess(destination, { expectedArchiveId, expectedSource })`. Its raw path
API stays main-only. Startup lists managed archives as unchecked and queues one
read-only assessment at a time; selecting an archive prioritizes its queued check.
The sidebar displays checking, ready, location unavailable, identity mismatch,
unsupported, incomplete, integrity issue or check failed. Only ready archives can
open. The header recheck icon retries the selected saved location explicitly.

Observations and revision numbers are session-only, separate from the unchanged
persisted associations. `archivesAPI.check(archiveId)` accepts only a registered
ID; `onAvailability` notifications contain only a revision. Imports wait for an
active assessment and pause subsequent queued checks. A failed check never removes
an association, repairs files, retries an import or changes the saved destination.
Legacy caches still require reimport; pending jobs still require explicit retry.
Relocation/reconnect and pending reconciliation are not implemented yet.

Message/body reads keep backend validation. A read failure clears stale chat/body
content and requests a new observation without automatically retrying the read.
Other archives finishing background checks do not reset the selected chat page.
No periodic filesystem watching or full-hash startup scan is performed.

```bash
PYTHONPATH=src python3 -m archive --machine assess /absolute/archive
PYTHONPATH=src python3 -m archive --machine assess /absolute/archive --expected-archive-id=ARCHIVE_ID --expected-source /canonical/recorded/source
```

The protocol v1 response is capped at 4 KiB including its envelope/newline.
Results have `state`, `reason`, `archiveId`, `summary`, and `provenance` fields.
Expected observations (including unavailable or unhealthy archives) use exit 0;
invalid requests and runtime/transport failures remain errors. States are `ready`,
`location_unavailable`, `unsupported`, `incomplete`, `identity_mismatch`,
`integrity_issue`, and `check_failed`. Only ready results include counts.
No private paths, filenames, export contents or exception text are returned.

Assessment never imports, repairs, migrates, creates a lock, or updates a registry.
It uses immutable read-only SQLite, refuses nonempty WAL/rollback journals, and
rechecks database identity/size/mtime and journals after inspection. This avoids
sidecar/recovery writes; it is not a lock or an adversarial snapshot guarantee.
Ordinary readiness checks verify completion, manifest agreement and original-file
existence/sizes, not full SHA-256 integrity. Same-size content changes require
the existing explicit `inspect --verify-files` check to detect.

Optional expected-source input should be the canonical absolute path recorded by
main, not an alias such as macOS `/var` for `/private/var`. On Windows, a lexical
mismatch is rechecked with OS realpath resolution for an existing 8.3 short-name
alias. This fallback queries directory metadata only, never source file contents.
Missing or inaccessible noncanonical aliases remain unmatched. Canonical lexical
matches need no source access, so assessment still works after source removal.
`provenance` contains only source/destination path-match booleans when requested
for a recognized ready/incomplete archive. Matching paths are not unique proof of
an import attempt and do not authorize registration or resume. Pending records
currently lack a controller-attempt token in the backend; automatic promotion is
not implemented. See `docs/plans/archive-status-and-recovery.md` for next steps.

## Desktop Verification

```bash
npm test
python3 -m unittest discover
npm run setup:electron
npm run test:desktop
```

The optional Playwright smoke test launches a real Electron window in a GUI
session with temporary synthetic exports and userData. Picker/confirmation
responses are mocked in main; it exercises real preload/IPC, Python import,
registration, paged chat, full-body chunks, stale-response guards and restart
without the source. It also checks offline startup, restored-path recheck,
disconnect during reading and reversed startup list replies. Additional injected
observations exercise all blocked UI states without damaging archive files.
It saves desktop/narrow screenshots to a temporary folder
(or `CHAT_ARCHIVE_ARTIFACTS`). Native folder-dialog interaction and Windows UI
must still be checked separately. Personal exports and the real app registry
are not used. For a manual isolated run, set `CHAT_ARCHIVE_USER_DATA` to a new
temporary folder before `npm start`.

Normal window/app close is blocked during an active operation; no cancel button
is provided before cooperative cancellation exists. Forced OS termination is
not clean cancellation. Atomic registry replacement does not promise full
power-loss durability on every volume.

The 2026-12-22 security update upgraded Electron 37.2.5 to 45.8.2 and replaced
the old download dependency tree. A clean installation and full
`npm audit --audit-level=moderate` (including development dependencies) reported
zero known vulnerabilities, down from four vulnerable packages. CI uses Node 24,
`npm ci --ignore-scripts` and the same full audit gate before Node tests. A zero
audit result is a dated registry result, not a guarantee that the app has no
vulnerabilities. See `docs/plans/dependency-security-update.md` for migration
decisions, tests and unverified platform/packaging work.
