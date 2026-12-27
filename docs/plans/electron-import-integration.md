# Electron Managed Import Integration Plan

## Goal

Connect the existing Python managed archive importer to the desktop app without weakening source preservation, verification, or recovery guarantees. This task documents the integration only; no implementation changes are included.

## Problem

The Electron UI still uses a source-dependent JSON cache importer. The managed Python importer on the safe-import and portability branches is not connected to the app. Users need to choose an export folder and a separate archive destination, recover interrupted work, and reopen a completed archive without the original export.

## Current behavior

- `src/electron/main.js` scans only direct child `.txt` files, spawns the parser for each file, merges all messages in memory, and writes `userData/archives/<path-hash>/index.json`.
- The picker chooses only a source. Registration stores that source path; there is no destination picker or managed import job integration.
- `addByPath` checks `archiveID` instead of `archiveId`. Renderer drop handling relies on `File.path`, guesses a directory from an empty MIME type, and opens the result twice.
- Preload exposes arbitrary synchronous JSON reading and requests `getUserDataPath`, but no corresponding main-process handler exists. The window enables Node integration and disables sandboxing.
- Renderer reads and renders every message at once, inserts sender names through `innerHTML`, and hardcodes the current user. These assumptions must not carry into a managed reader.
- The Python managed CLI now on main provides `import`, `resume`, and `inspect`, with a final count/identity JSON summary. It does not yet provide message-page queries, progress events, cooperative cancellation, or structured error responses.
- Managed imports copy and verify originals, index into SQLite, and require database completion plus a matching manifest before reopening. Incomplete imports need their recorded source and original destination. Media inventory is not yet message-to-media matching.
- `origin/main` at `83a56f9` includes safe import, portable storage, and the Windows CI fix through PR #5. The documentation branch was fast-forwarded to this base; no dependency cherry-picks are needed.

## CI Findings

Checked GitHub API on 2026-12-17 for portability commit `c20afdea6c2238b3d3b0ef6ee2ea8b8bf41382c2`.

- Run: https://github.com/elllaPark/chat-archive/actions/runs/45533256323
- Triggered 2026-11-25; completed with `failure`.
- Ubuntu Python 3.12 and 3.13: success.
- macOS Python 3.12 and 3.13: success.
- Windows Python 3.12 and 3.13: failure in `Run parser and archive tests`.
- Initial public annotations only reported exit code 1 and the log API returned HTTP 403. Authenticated browser inspection subsequently identified inconsistent DirEntry/path identity comparisons and SQLite cleanup after failed test setup.
- Real exFAT verification remains separate from runner success.

Resolved by `cfa3a9d`: both inventory snapshots use fresh non-following Path.lstat(), and tests register SQLite cleanup immediately. Run https://github.com/elllaPark/chat-archive/actions/runs/50189958821 passed all six jobs (Windows/macOS/Ubuntu, Python 3.12/3.13). This verifies the fix commit, not a new run on merge commit `83a56f9`. Backend dependencies are now merged; real exFAT and desktop GUI validation remain separate.

## Plan

The backend CI prerequisite is resolved. Start with a tested subprocess protocol and paged read contract, then implement the smallest picker-to-import-to-open path, add restart recovery, and only afterwards add drag/drop and cooperative progress/cancellation. Preserve the current chat layout rather than redesigning it.

### First implementation milestone: backend bridge and bounded reads

Deliver this as a separate feature branch from current main after this plan is reviewed. No renderer or import algorithm rewrite is part of this first milestone.

- Add an opt-in protocol version 1 machine mode to the existing CLI. Initially emit only structured completion/failure responses; phase progress and cancellation remain later milestones. Keep default manual commands compatible.
- Add a read-only message-page command for completed managed archives. Use the bounded-preview and separate-body contract below; never silently truncate stored content. Validate archive completion and schema, use parameterized SQL, and include archive identity in responses.
- Order by `(timestamp IS NULL, timestamp, id)` ascending, placing missing timestamps last and using the database ID to break ties. Cursor validation must bind to archive identity and ordering version; malformed or mismatched cursors fail explicitly. No timestamp timezone conversion in the query layer.
- Add a main-process adapter that resolves a trusted development Python executable, launches without a shell, checks protocol version, bounds output, and rejects missing runtime, invalid JSON, nonzero exits and missing completion. A caller supplies only main-approved paths. Do not expose the adapter to the renderer yet.
- Test real synthetic Python subprocess round trips plus mocked JS lifecycle failures. Verify paging does not duplicate or omit equal-time/null-time records, and the reader never writes archive data.
- Expected files for this slice: `src/archive/__main__.py`, proposed `src/archive/protocol.py` and `queries.py`, proposed `src/electron/archiveService.js`, focused Python/JS tests, `package.json`, CI and README. Update this plan with actual decisions before editing implementation code.
- Done means import/inspect/page/body-chunk requests can be invoked through the adapter with validated responses and passing tests. It does not mean folder picker, UI, registry, resume controls or drag/drop are connected.

### Long-message response contract

These are agreed starting limits, to be tuned using synthetic measurements rather than treated as proven performance guarantees:

| Item | Initial limit |
| --- | --- |
| Message page | Default 100 messages, maximum 500 |
| Serialized page response | Maximum 1 MiB (1,048,576 UTF-8 bytes), including JSON envelope, escaped strings, metadata and cursors |
| Body preview per message | Maximum 16 KiB (16,384 UTF-8 bytes) of original body text |
| Full-body retrieval | Separate requests, maximum 64 KiB (65,536 UTF-8 bytes) of original body text per chunk |

- Preserve the complete body in SQLite and retain the original export. Previewing and chunking are read/display behavior only, never a storage mutation.
- Each list item includes its message ID, preview `content`, `contentTruncated`, and `contentByteLength` (UTF-8 byte length of the complete body). Explicitly mark shortened content; the UI offers an entire-message view instead of presenting a preview as complete.
- Enforce the page budget against the actual serialized UTF-8 response, not character count or a sum of body lengths. Return fewer messages when the byte budget is reached. Reserve space for the response envelope and next cursor. Reduce a display preview further if necessary and mark it truncated; do not skip a record to make the page fit.
- The page cursor advances only past the last returned message. The next request must neither repeat nor omit messages when byte limits are reached before count limits. A nonterminal page must make forward progress; reject unrepresentable non-body metadata with a structured error rather than loop on an empty page or silently drop it. Bound list metadata; raw diagnostic payloads do not belong in list responses.
- Add a separate read-only body-chunk command and scoped preload method such as `archives.messageBody(archiveId, messageId, bodyCursor)`. Bind the opaque body cursor to archive identity, message identity and protocol version; it is independent of the message-page cursor. Return the body fragment, an explicit completion flag and the next body cursor when needed. Reject invalid, mismatched and out-of-range cursors.
- Split previews and chunks only at valid UTF-8 code-point boundaries; preserve Korean text and emoji bytes without replacement characters. Chunk boundaries are transport boundaries, not visual breaks: reassembly must exactly reproduce the stored body, including multiline whitespace. Grapheme sequences may span chunks and must not acquire inserted separators.
- The 64 KiB body-text cap does not imply a 64 KiB JSON record cap: escaping adds overhead. Define a bounded serialized body-response limit large enough for worst-case escaping plus a bounded envelope, and align the Electron adapter's record limit with it before implementing the protocol.
- Fetch body chunks only on demand. Keep loaded text and rendered DOM bounded in the entire-message view through incremental/windowed display; do not concatenate an arbitrarily large body into one DOM node or eagerly fetch every chunk. Allow the reader to stop loading/close the view.
- Avoid reading the complete body or full metadata into memory merely to make a preview or one chunk. Bounded SQL retrieval/encoding work must be part of the implementation and synthetic scale tests, not only bounded IPC output.

## Proposed approach

### Ownership and process boundary

- Keep copying, hashing, SQLite writes, readiness checks, and archive queries in Python. Electron main owns dialogs, process lifecycle, approved path associations, and local registration. Renderer owns display state only.
- Use `spawn` with an argument array and no shell. Resolve the Python executable and module root centrally; use a controlled `PYTHONPATH`/working directory rather than the launcher's current directory. Support an explicit development runtime setting and report missing/incompatible Python before creating an import. A standalone release must bundle a runtime or packaged backend; it must not require users to install Python.
- Add an opt-in machine-readable CLI protocol so existing manual CLI behavior remains compatible. Define versioned bounded JSON-line messages such as `started`, `progress`, `warning`, `completed`, and `failed`. Reserve stdout for protocol data. Cap and sanitize stderr; do not send traceback paths or chat contents to the renderer by default.
- Consider success only after a valid completion response, exit code zero, and managed archive inspection. Reject malformed/truncated output, oversized records, and contradictory response/exit status. A process crash never registers an archive as ready.

### Picker-first workflow

1. Main opens a native source-directory picker. Cancellation leaves state unchanged.
2. Main opens an archive-parent picker and allocates a new child directory using an opaque ID, without overwriting existing content. Show/confirm the actual destination before starting.
3. Issue an opaque request/job token bound to the initiating window and approved paths. Renderer cannot substitute arbitrary filesystem paths or executable arguments.
4. Start one active import for the MVP. Reject duplicate starts explicitly; Python's writer lock remains the authoritative destination lock.
5. Display an indeterminate running state initially. Register readiness only after Python verifies completion. Store archive identity from the managed manifest, not an MD5 of the source path.
6. Load a bounded message page from the completed archive and display it using safe DOM text APIs. Do not recreate a whole-history JSON cache.

### IPC and read contract

Proposed narrow preload methods (final names to be agreed before implementation):

- `imports.chooseSource()`, `imports.chooseDestination(sourceToken)`, `imports.start(requestToken)`.
- `imports.listPending()`, `imports.resume(jobToken)`, `imports.getStatus(jobToken)`.
- `imports.onUpdate(callback)` returns an unsubscribe function; do not expose raw IPC events. Validate sender window, token ownership, arguments, and payload sizes in main.
- `archives.list()`, `archives.open(archiveId)`, `archives.messages(archiveId, cursor, limit)`, `archives.locate(archiveId)`, `archives.forget(archiveId)`.
- `archives.messageBody(archiveId, messageId, bodyCursor)` retrieves full text incrementally under the long-message contract; page and body cursors are not interchangeable.
- Bind archive IDs to main-owned paths. Do not expose arbitrary JSON, SQLite, or filesystem reads. Opening/reading goes through a read-only Python query command.
- Query pages using deterministic `(timestamp, id)` ordering, with an explicit null-timestamp position and an opaque cursor. Preserve equal-time messages; never order by timestamp alone. Bound page size and rendered DOM count. Earlier-page navigation must not reset the reader's scroll position.
- Remove the old broad preload helpers once their callers are migrated. Audit renderer scripts before disabling Node integration and enabling sandboxing/context isolation for the migrated window. Sender names and message bodies must use `textContent`, not HTML interpolation.

### Registration, restart, and compatibility

- Persist a small versioned local registry atomically, separate from archive data: archive ID, destination, optional user label, and last-opened state. Track pending attempts separately before launch so an interrupted app can offer resume.
- Treat Python journal/manifest as truth; registry status is a hint. Reconcile after app restart and after completion-before-registry-write failures. An incomplete archive must never appear as ready.
- Keep interrupted attempts discoverable. Resume only the recorded destination/source; do not silently relocate an unfinished archive. Missing source or disconnected drives require a clear recoverable state, not deletion.
- Opening an existing completed archive uses inspection without automatic full rehash on every UI request; retain explicit integrity verification separately. Large-file inspection is still asynchronous to the renderer.
- After relocation, use a picker and inspect the selected archive identity before updating its registry path.
- Preserve existing cache entries without deleting or silently converting them. Mark them as legacy cache entries in the adapter, distinguish missing cache from missing managed archive, and offer explicit reimport into a separate managed destination. Legacy entries are not verified backups.
- `forget` removes only registry association, never originals, SQLite, or a managed destination. Data deletion requires a separate future design and explicit confirmation.

### Archive status and recovery follow-up

See [Archive Status And Recovery](archive-status-and-recovery.md) for the next
scoped plan: read-only availability assessment, confirmed same-ID reconnect,
and pending-attempt reconciliation. This is planning only; the recovery milestone
below remains unchecked until implementation and verification are complete.

### Progress, cancellation, and drag/drop

- Add phase-aware, throttled progress from the backend after the first vertical slice: inventory, copy, verification, indexing, finalization. Do not invent percentages for phases without known totals.
- Add cooperative cancellation at safe checkpoints with persisted state, including chunk-copy and indexing boundaries. Do not label a force-killed process as cleanly cancelled. Define timeout and app-close behavior; retain recoverable data after forced termination. Do not ship a cancel button before this contract exists.
- Add preload-assisted dropped-file path resolution appropriate to the installed Electron version, and main-process directory validation. Feed the same source approval/destination workflow as the picker. Do not trust MIME type, renderer `File.path`, or renderer-supplied arbitrary paths.
- Defer thumbnails, media-to-message matching, search, date navigation, multiple concurrent imports, and visual redesign. Imported media remains preserved even before inline playback is available.

## Approach

Use the existing managed Python service as the single data authority, a small main-process process/registry adapter, and a narrow preload API. Deliver incremental end-to-end slices instead of implementing a new general-purpose backend server.

## Why this approach

It reuses tested copy/recovery behavior and Python's built-in SQLite support, keeps private data local, avoids duplicating database rules in JavaScript, and prevents the renderer from gaining arbitrary filesystem access. Picker-first delivery separates import correctness from drag/drop mechanics. Paged reads avoid returning to a full-history cache for very large archives.

## Alternatives considered

1. Reuse `indexArchive` and only repair folder dropping: simpler initially, but leaves originals unpreserved, CSV unsupported in that route, no destination choice, and no managed recovery.
2. Add Node SQLite access and write the import flow in Electron: adds a second data implementation and possibly native packaging dependencies; Python already owns schema and verification.
3. Run a localhost HTTP server: unnecessary port/lifecycle/security surface for a single local desktop client. A persistent Python worker can be reconsidered if measured process startup overhead warrants it.
4. Build drag/drop, cancellation, media playback, and search together: broadens risk and makes failures harder to isolate. Use explicit milestones instead.
5. Return every message body without a size limit, or fail an entire page because one body is large: rejected because either approach makes normal navigation fragile. Explicit previews and separate chunked reads preserve content and bound routine responses at the cost of an additional read contract and view.

## Decision log

- Date: 2026-12-17
- Decision: Document from `origin/main` on `docs/electron-import-plan`; implementation is blocked on backend dependency integration and Windows CI diagnosis.
- Reason: Main lacks the managed backend, and the portability matrix is not green.
- Tradeoff: The plan can be reviewed now, but is not authorization to skip backend validation.

- Date: 2026-12-17
- Decision: Python owns managed archives and read queries; Electron uses a versioned subprocess protocol with scoped IPC.
- Reason: Reuse safety guarantees and avoid a server or duplicate database logic.
- Tradeoff: Runtime packaging and process protocol tests become necessary.

- Date: 2026-12-17
- Decision: Resume planning from merged main `83a56f9`; split the backend bridge/read contract from UI wiring.
- Reason: Fix commit cfa3a9d passed the full platform matrix and PR #5 brings the dependencies onto main. A small first slice lets process and paging behavior be tested independently of dialogs/DOM.
- Tradeoff: The first implementation milestone has no new visible UI. Release runtime packaging, progress and cancellation remain explicit later work.

- Date: 2026-12-17
- Decision: Separate bounded list previews from on-demand full-body chunks: 100/500 messages, 1 MiB serialized page, 16 KiB preview text, 64 KiB body-chunk text.
- Reason: A single large message must not stall ordinary navigation or require dropping original content. Explicit truncation metadata prevents a preview being mistaken for the full message.
- Tradeoff: Adds a body-specific cursor and incremental full-text view. Limits are initial tuning values; serialized escaping overhead and bounded backend reads require dedicated tests.

## Expected files to change during implementation

- `src/electron/main.js`: dialog/IPC wiring, lifecycle, remove the legacy importer from the new import path.
- `src/electron/archiveService.js` (proposed): process/runtime adapter and protocol validation.
- `src/electron/archiveRegistry.js` (proposed): atomic versioned registrations and pending attempts.
- `src/electron/preload.js`: scoped methods, subscriptions, dropped-file helper; remove arbitrary reads.
- `src/renderer/handleArchive.js`, `index.html`, and existing styles as needed: bounded reader, import states, safe rendering, resume/locate controls.
- `src/archive/__main__.py` and small protocol/query modules as needed: machine mode, read-only paging, structured failures; preserve manual CLI compatibility.
- `src/archive/managed.py` and `copying.py`: progress/cooperative cancellation in a later slice, not a rewrite of the copy algorithm.
- New focused JS adapter/registry/IPC tests and Python protocol/query tests; existing managed/copy tests for cancellation and interruption cases.
- `package.json`, CI workflow, README, and AGENTS.md: test commands, runtime requirements, current architecture and removal of stale no-tests/cache-only guidance.
- This plan: implementation log and checked milestones. No private fixtures or generated archive files.

## Implementation steps

- [x] Inspect CI result and Electron/backend boundaries; record evidence and limitations.
- [x] Write this plan before implementation.
- [x] Obtain Windows tracebacks, fix separately, and confirm backend CI passes.
- [x] Integrate backend dependencies into the implementation base through reviewed branches.
- [x] Specify/test machine protocol, runtime discovery, and bounded read-only message query (local verification; new CI pending push).
- [x] Implement picker-first import, completion inspection, registration, and bounded initial reader (local native smoke test with mocked picker responses).
- [ ] Add pending-attempt reconciliation, resume, relocation, and non-destructive legacy handling.
- [ ] Add backend progress/cooperative cancellation and app-close behavior.
- [ ] Add validated drag/drop through the shared import route.
- [ ] Complete synthetic desktop smoke tests, update documentation, and record actual platform results.

## Verification plan

- Python: existing parser/archive regression suite plus machine protocol, readonly paging, identical timestamps/null timestamps, cursor bounds, unsupported schema, corrupt/incomplete archives, and structured failures. Test count and byte boundaries, actual JSON escaping/envelope overhead, previews with correct byte lengths/truncation flags, and byte-limited pages without skipped/duplicated messages. Reassemble body chunks and compare exactly with stored Korean, emoji, combining sequences and multiline text; reject swapped archive/message/page/body cursors. Include a single body far larger than a page, control-character-heavy text, oversized metadata, and bounded backend memory checks.
- JavaScript: use a lightweight built-in test runner where suitable; fake spawn/dialog/IPC for no-shell arguments, missing runtime, malformed/oversized output, nonzero exit, completion validation, duplicate starts, forged tokens, subscription cleanup, and atomic registry failures.
- Recovery: terminate during copy, indexing, manifest publication, and registry registration; restart and verify safe resume/no duplicate indexing/no false ready status.
- Synthetic desktop smoke test: select source/destination, cancel each dialog, import TXT and CSV with media files, open messages, restart, disconnect/reconnect destination, resume, relocate a completed archive, and forget without deleting data.
- Security: hostile sender/message strings render as text; renderer cannot read arbitrary files or invoke arbitrary commands. Validate sandboxed preload and invalid IPC senders.
- Scale: use generated large message fixtures to check bounded responses/DOM, responsive UI, and earlier-page scroll preservation. Verify entire-message viewing loads on demand, closing stops further loads, and already loaded chunks do not grow memory/DOM without bound. Avoid private exports and do not claim 20 GB performance without measurement.
- Platform: run Python and JS tests in CI on macOS/Windows/Linux, and desktop smoke tests where available. Record real exFAT results separately. A green runner is not proof of removable-drive power-loss safety.
- Planning task only: check Markdown/diff and confirm no source files changed; no implementation or GUI test is claimed here.

## Open questions

- Initial wire limits/cursor encoding are implemented in the backend bridge slice below. Should measurements change the initial page/chunk/time limits? Do not treat synthetic fixtures as proof of 20 GB performance.
- Which runtime packaging strategy will be used for standalone distribution? Resolve before release, while keeping development runtime selection explicit.
- What should the default archive parent be, and should labels be user-entered? Never require a private chat title in a stored folder name.
- The current user identity cannot be inferred safely from export text alone; replace the hardcoded sender with neutral rendering or explicit user selection.
- Exact progress/cancellation checkpoint semantics need a separate small contract before implementing controls.
- Network shares, removable-volume identity and Windows long paths remain outside verified support; surface limitations rather than silently promise them.

## Risks / follow-ups

Subprocess startup and read-only archive inspection may be expensive at scale; measure before introducing a persistent worker. Managed indexing still has memory costs that paging alone does not solve. Runtime distribution, unknown-format outcomes, unsupported archives, interrupted registry writes, and disconnected drives require explicit user-facing states. Media preservation does not imply media matching or playback is finished.

## Changes made

The initial planning task added only this document. The backend bridge slice now
adds `src/archive/protocol.py` (versioned envelopes and byte caps),
`src/archive/queries.py` (read-only keyset pages and bounded full-body chunks),
and `src/electron/archiveService.js` (trusted runtime discovery, no-shell spawn,
bounded response validation, independent post-import inspection).
`src/archive/__main__.py` exposes opt-in machine commands without changing
existing manual command output. `tests/test_archive_queries.py` and
`tests/electron/archiveService.test.js` cover query/protocol/adapter behavior.
`package.json` runs Node tests, the CI workflow adds the Node runner, and README
and AGENTS.md describe the current boundary and commands. This plan records the
contract and results. No schema, renderer, preload, main.js or private-data changes.

## Verification

- `python3 -m unittest discover`: 98 tests, 97 passed, 1 skipped because the host filesystem cannot create case-distinct filenames.
- `npm test`: 10 Node tests passed, including actual Python import/inspect/page/body/resume subprocess round trips and long Unicode body reassembly.
- Query cases: count/serialized-byte boundaries, escaped control characters/NUL, exact preview cutoff, equal/null timestamps, empty archives/bodies, invalid/cross-kind/cross-message cursors, metadata limits, incomplete/corrupt/future-schema rejection, unchanged archive bytes.
- An 8 MiB synthetic body test verifies peak traced Python allocation stays below 2 MiB for page/body reads. This is not a bound on SQLite native allocations, existing archive inspection, or the import parser's memory.
- Adapter cases: missing/incompatible runtime, safe retries, malformed/missing/duplicate/truncated/invalid-UTF-8 responses, wrong versions/commands/status/identity, extra fields, oversized stdout/stderr, timeout termination, shared runtime probes and no-shell arguments.
- `git diff --check` passed. No GUI verification is claimed: no UI or IPC was wired. Remote Windows/macOS/Linux execution requires a later authorized commit/push; real exFAT remains unverified.

## Implementation log

### Picker-to-reader slice (2026-12-18)

- 2026-12-21 continuation: normalize synthetic test roots with realpath to match the controller's canonical folder paths (rather than weaken its containment check). Re-run Node/Python suites and isolated native Electron smoke tests; fix integration defects revealed by those tests, inspect desktop/narrow screenshots, and update README/AGENTS and this log. No private exports, archive deletion, commit or push is authorized in this continuation.

- Goal: connect native source/destination selection to managed import, persistent registration and bounded chat reading on feature/electron-import-ui, based on merged main ec57c2f. No media matching, search, drag/drop, cooperative cancellation or packaging work.
- Plan: introduce a small atomic main-owned registry and testable import controller; replace legacy IPC/preload filesystem exposure; connect the existing chat layout to paged reads and an on-demand bounded body viewer; test synthetic workflows and desktop rendering.
- Approach: one no-path-argument `archives.add()` orchestrates source picker, parent picker and native confirmation in main. Source/destination never come from renderer arguments; this replaces the proposed multi-token picker API with an equivalent narrower boundary. One application-wide operation includes dialogs and import. Persist a pending attempt before spawning; promote only after independent inspection and atomic registration. A registry failure after backend completion preserves the pending record for retry.
- Why: reuses the tested backend, keeps path authorization out of the renderer, and preserves existing private caches/config without destructive conversion. No server or whole-history JSON cache.
- Alternatives: renderer-provided folder paths and arbitrary readJson were rejected for security; loading legacy caches into the new reader was deferred to avoid claiming they are verified backups; storing registration inside the source folder would break independent archives.
- Registry: separate versioned userData/archive-registry.json, atomic temp+fsync+rename; malformed files fail closed, never reset silently. Store managed identity/destination/counts and minimal pending records with opaque IDs. Preserve legacy config.json/cache untouched and show legacy entries as reimport-required. Forget removes only registry association. Pending imports remain visible; add explicit retry using the recorded destination/source, without moving unfinished data. Relocation and deeper startup reconciliation remain a later milestone.
- IPC: sender must be the current window main frame at the exact local index URL. Validate IDs/cursors/message IDs; resolve managed paths only from registry. Safe result envelopes never forward Python stderr or stack traces. One fixed import-status event with unsubscribe; status/list methods recover UI state after reload. Disable Node integration, enable sandbox/context isolation, block external navigation/window opening.
- Reader: replace each bounded 100-message page rather than append an entire history. Previous/next navigation uses page-start cursors with a bounded cursor history. Keep scroll offsets for retained pages. Stale async results cannot replace a newer archive/page. Sender/body text uses textContent; unknown timestamps stay neutral, no hardcoded current sender. Long-body dialog displays one 64 KiB chunk at a time with bounded previous/next history; closing or changing archives invalidates pending responses. Re-fetching chunks is preferred over unbounded text accumulation.
- Lifecycle: no cancel control before cooperative backend support. While an import is active, prevent normal window/app close with a clear message rather than orphan a subprocess. OS force termination remains recoverable via persisted pending records, not a clean cancellation guarantee.
- Expected files: electron/main.js, preload.js, new archiveRegistry.js and archiveController.js; renderer/index.html, handleArchive.js, style.css, chat.css; focused Node controller/registry/preload/renderer tests and desktop smoke test support; package test scripts/lockfile only if dependencies require it; README/AGENTS and this plan. Existing adapter/query schema unchanged unless integration exposes a necessary defect.
- Verification: synthetic picker cancellation/confirmation, overlap, duplicate start, subprocess failure, save failure/retry, restart, identity mismatch, forget preservation, hostile IPC and text, late response isolation, bounded pages/body chunks. Run Python regressions and Node tests. Install the pinned Electron runtime if missing and use an isolated temporary userData, never personal archives/config. Record native dialog versus mocked-dialog coverage honestly and inspect desktop/narrow screenshots.
- Open questions: UI labels default to the source basename locally (not public logs or folder names); managed stored folder names use UUIDs. No current-user inference or media playback yet. Legacy viewing/relocation beyond explicit reimport remains follow-up work.

- [x] Add registry/controller and workflow tests.
- [x] Replace IPC/preload and connect bounded renderer.
- [x] Verify tests, desktop/narrow views, and document limitations locally.

#### Picker-to-reader verification log (2026-12-21)

- Fixed the failing controller test by resolving its temporary root before comparing paths. Production containment checks were preserved. Corrected synthetic smoke-test AM timestamps to stay within 08:00-11:24, rather than accidentally placing 12 AM records first.
- `npm test`: all 20 Node tests passed. These cover folder cancellation/confirmation, overlap, duplicate start, failed setup/import, registry write failure/retry, preserved data on forget, malformed registry/atomic-write failure, IPC sender/argument checks, sandboxed preload and existing adapter round trips.
- `python3 -m unittest discover`: 98 tests, 97 passed, 1 skipped (host cannot create case-distinct files).
- `npm run test:desktop`: passed repeatedly on the local macOS host. Real Electron/preload/IPC/Python imported 205 synthetic messages and an attachment; checked 100/100/5 paging, previous-page scroll restoration, UTF-8 full-body reassembly, source preservation, retained legacy config, restart with source removed, and stale body/page response guards. No renderer page errors were observed.
- Inspected desktop, first-page, full-body and 420px narrow screenshots. No horizontal overflow/overlapping controls observed. Limited long previews visually so the explicit full-message action remains reachable. Scalar registry fields/counts are validated before use.
- Desktop smoke uses mocked native picker/confirmation responses; actual OS folder-dialog interaction, native Windows UI and real exFAT are not claimed as tested. No personal chat exports, app registrations or caches were read/modified. Temporary test archives were cleaned; synthetic screenshots remain outside Git.
- README and AGENTS now describe managed registration, restricted IPC, bounded reader, retry/forget behavior and smoke-test commands. Added Playwright as a development-only dependency for the optional GUI test; the regular Node test command remains cross-platform without shell glob expansion.
- `npm audit --json` on 2026-12-21 reports four vulnerable packages (three high, one moderate): electron, extract-zip, http-cache-semantics and semver. Runtime/dependency remediation is a separate release blocker; no broad upgrade was performed in this task.
- Remaining work: actual native picker/manual platform checks, richer startup reconciliation/relocation, progress/cooperative cancellation, drag/drop and media matching. This completes the local picker-to-reader slice, not all Electron integration milestones. No commit or push performed.

### Backend bridge slice contract

- Branch: feature/electron-archive-bridge, based on merged main 5f6094c.
- Protocol v1: opt-in `--machine` before command; one newline-terminated UTF-8 JSON response with protocolVersion, command, status and result/error. Commands: runtime, import, resume, inspect, messages, body. No progress or renderer exposure in this slice. Python >=3.12 is the tested development runtime; executable selection is trusted main-process configuration, never renderer input.
- Response limits include the envelope and newline: 1 MiB for messages/general responses, 512 KiB for body (covers 6x JSON escaping of 64 KiB text). The adapter caps stderr at 16 KiB without forwarding its private content, rejects malformed/duplicate/missing/contradictory responses and validates command-specific result fields. Read/runtime requests have bounded timeouts; imports have no artificial short timeout and remain a later cancellation milestone.
- Cursors are canonical base64url JSON, maximum 2 KiB, version/kind/archive/index identity bound. Page cursor stores the last database message ID; retrieve and validate its timestamp inside a read-only snapshot, then use timestamp/null/ID keyset ordering. Body cursor adds message ID and UTF-8 byte offset; validate range and code-point boundary. Cursors are validated positions, not authorization tokens; main owns allowed paths and IDs.
- Use readonly SQLite blob handles to read bounded UTF-8 body prefixes/chunks and bounded scalar metadata without selecting whole message bodies or raw metadata JSON. Preserve embedded NUL and multiline text. Inspect completed archive before queries and check identity again in the query transaction. Existing inspection's inventory/manifest memory cost is not solved by this slice.
- Keep list metadata bounded (sender 4 KiB, timestamp 128 bytes, type 64 bytes). Fail explicitly on oversized/non-text metadata. Read one candidate at a time; page cursor advances only for appended messages. Empty archives return an empty terminal page. Payload text is decoded strictly at complete code-point boundaries.
- Expected changes: protocol.py, queries.py, archive/__main__.py, electron/archiveService.js, focused Python and JS tests, package.json test command, CI Node test step, README and AGENTS.md accuracy updates, this log. No schema changes or UI wiring.
- Alternatives: full SELECT bodies then truncate wastes backend memory; Node SQLite duplicates the data layer; HTTP server adds lifecycle surface. The existing Python subprocess boundary stays in place.
- Verification: existing CLI compatibility/regressions; actual synthetic import/inspect/page/body subprocess round trips; equal/null timestamps, escaping/byte caps, cursor misuse, read-only byte preservation, oversized metadata and bounded body reads; mocked adapter stream/lifecycle failures. Windows/macOS/Linux CI pending a later authorized push.
- Implementation: added the listed modules/tests and kept the default manual CLI output. During validation, tightened Node cursor syntax checks, strict envelope/result schemas and independent import/resume inspection. Used an explicit Node test filename so the command does not depend on shell glob expansion on Windows.
- Completed locally: protocol/runtime/query milestone only. Picker, registration, restart UI, DOM/windowed full-text view, cooperative progress/cancel and release runtime packaging remain unchecked milestones. No commit or push performed.

- 2026-12-17: Inspected current Electron sources and managed backend branch; fetched remote refs and checked the public Actions API. Documented four passing jobs, two failing Windows jobs, the 403 log-access limitation, and implementation prerequisites. Created a documentation-only branch from `origin/main`.
- 2026-12-17: Confirmed PR #5 merge at origin/main 83a56f9 and ancestry of fix cfa3a9d. Returned to docs/electron-import-plan and fast-forwarded it to main while preserving this untracked document. Recorded successful fix-commit CI and narrowed the first milestone. No implementation changes made.
- 2026-12-17: Recorded the user-approved long-message policy, independent cursors, explicit preview metadata, UTF-8-safe chunking, serialized page budget and bounded full-text display. Added boundary/reassembly verification and replaced the resolved oversized-message question with remaining wire-format details. Documentation only.
