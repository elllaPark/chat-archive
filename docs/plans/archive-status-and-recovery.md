# Archive Status And Recovery

## Milestone 2 implementation contract (2026-12-29)

### Goal
Show current archive availability at startup without changing stored associations
or archive contents. Branch: feature/archive-status-ui; base: main e1ab836.

### Plan
Add a main-only session observation queue, wire ID-only checking and sanitized
change notifications, then render availability and test startup/retry/races.
Expected files: src/electron/archiveAvailability.js (new), archiveController.js,
main.js, preload.js; src/renderer/handleArchive.js, index.html, style.css;
tests/electron/archiveController.test.js, tests/smoke/electron-import.cjs;
README.md, AGENTS.md and this planning document. No Python/schema changes.

### Approach
- The first list returns unchecked records and schedules one assessment at a
  time. Selecting a record prioritizes it over other queued records. Repeated
  requests share an active/queued check; explicit recheck refreshes a terminal
  observation. List reads do not repeatedly retry failed observations.
- Observations/revision numbers live only in main-process memory. List results
  carry a revision; availability events carry only the revision. Registry paths
  never cross IPC. Removed or replaced associations invalidate late results.
- Imports wait for an active assessment and pause further queued assessments.
  No startup retry, recovery, relocation, promotion, deletion or registry write.
- Opening/messages/body require a ready observation; actual message/body reads
  retain their existing backend validation. Ready is inspection/size readiness,
  not full hash verification. Runtime/transport failures are check_failed, not
  evidence of corruption. No filesystem watcher or periodic polling in this slice.
- UI shows unchecked/checking/ready and all negative observations, with a selected
  archive recheck icon. Blocked records keep their association and can be forgotten
  without deleting files. Pending and legacy records retain their existing flows.
  Selection/check changes invalidate message/body requests and stale list replies;
  unrelated background checks must not clear the current chat. Read failures clear
  stale content and request a fresh assessment without an automatic retry loop.

### Why this approach
Reuse the bounded read-only assessment adapter and narrow IPC. A serial queue
limits disk/process contention, while session state avoids persisting transient
external-drive failures. A separate small queue module keeps import orchestration
and renderer DOM code focused on their existing responsibilities.

### Alternatives considered
- Parallel checks: faster on small sets, but compete for removable-drive I/O and
  subprocess resources. Defer until measured need.
- Persist availability or auto-repair on startup: can turn a temporary disconnect
  into stale truth or writes. Keep association and observation separate.

### Changes made
Added a separate archiveAvailability.js queue and integrated it in the controller,
main and preload. Added selected-state rendering/recheck and stale list/page/body
guards in renderer JS/HTML/CSS. Extended controller and desktop smoke coverage;
updated README/AGENTS. No Python, registry schema or dependency changes.

### Verification
Controller tests: initial state, serial priority/deduplication, import exclusion,
sanitized failures, explicit retry, unchanged registry bytes and stale results.
IPC/preload tests: main-frame/ID-only authority and subscription cleanup.
Native Electron smoke: existing import/paging/body/source-independent restart plus
offline startup, restored-location recheck, blocked chat and desktop/narrow layouts
using only synthetic temporary data. Run Python/Node regressions and diff checks.

### Risks / follow-ups
Assessment scans the inventory, may time out on large archives and is not a lock
against external modification. No 20 GB, Windows GUI, exFAT or power-loss claim.
Reconnect, pending reconciliation, hash auditing and cancellation stay deferred.

### Milestone 2 implementation log
- Added the session-only queue, startup/on-demand ordering, active request sharing,
  association generation checks and import exclusion. Controller open/page/body
  operations require readiness; the backend still validates actual reads.
- Added revision-only notifications and a registered-ID check API, under the
  existing sender/frame/argument-count restrictions. No raw-path renderer API.
- Added text availability labels, recheck/forget controls for blocked records,
  stale list/page/body guards and clearing on a removed association. Background
  observations for other records do not reset the current chat.
- Synthetic controller tests verify serial selection priority, retry, every
  negative outcome, unchanged registry bytes, import exclusion and invalidation.
- Python regression: 122 tests, 120 passed, 2 platform/filesystem skips. Node 24:
  28 tests passed. Native macOS Electron smoke passed with 205 synthetic messages,
  source-independent restart, offline/restored location and mid-read disconnect.
  Reversed startup replies and injected blocked states exercise renderer races
  without corrupting archives. Native dialogs remain mocked. An intermediate test
  used a nonexistent ElectronApplication wait helper; corrected to the supported
  page wait plus main-process assertion before the successful rerun.
- Desktop and 420px narrow screenshots were inspected: status text, controls and
  messages fit without horizontal overflow. No personal exports/userData used.
- No commit, push or new remote CI run requested. Native Windows GUI, real
  removable drives, 20 GB performance and power-loss behavior remain unverified.

## Goal

Make registered archives and interrupted imports understandable and recoverable
after restart, missing storage, or relocation, without deleting original data.
The original docs/archive-recovery-plan branch was planning only. Milestone 1
is implemented separately on feature/archive-assessment as recorded below.

## Problem

A saved association does not prove that its destination is currently accessible
or still contains the same archive. Users must be able to distinguish an
unavailable location from an incomplete import or a failed inspection without
being told incorrectly that data was deleted or corrupted.

## Current behavior

Baseline inspected before milestone 1, at main c59f3d4:

- `archiveRegistry.js` stores version 1 associations and pending attempts in
  userData/archive-registry.json using atomic replacement. Invalid registries
  fail closed; legacy configuration/cache files are not modified.
- `archiveController.list()` labels every registered managed archive ready
  without checking storage. `open()` inspects the archive and compares its ID.
- Failed imports remain pending and Retry survives restart. `executeAttempt()`
  chooses resume when archive.sqlite exists, otherwise starts import. File
  existence alone does not establish that a database is valid or resumable.
- A completed backend import whose registry promotion failed can already be
  retried. There is no comprehensive read-only startup reconciliation or picker
  to reconnect a completed archive at a new location.
- Python `inspect_archive()` requires completed SQLite state, a matching
  manifest, and verified-file existence/sizes. Full SHA-256 checking is optional.
  It supports moved completed archives without their source export.
- Incomplete imports require their recorded source and original destination.
  Python machine mode collapses most inspection failures into
  archive_operation_failed; precise UI classifications need typed outcomes,
  not parsing exception messages.
- Existing controller tests cover persisted retries, registration failure,
  identity mismatch, atomic-save failure and non-destructive forget. They do
  not establish removable-drive or relocation UI coverage.

## Plan

Implement read-only classification first, then scoped reconnect actions, then
pending-attempt reconciliation. Keep each milestone independently testable.
Do not add progress, cancellation, drag/drop, media matching or automatic repair.

## Proposed approach

### Separate persistence from observations

Keep durable associations, pending attempts, and live check results separate.
Do not persist a transient unavailable result as deletion or rewrite an archive.
List entries immediately as unchecked; asynchronously check with concurrency 1,
prioritizing the selected archive. Avoid blocking initial rendering and do not
start a Python process for every archive at once. Existing inspection scans the
file inventory, so it is not an O(1) health check or a 20 GB performance promise.

Proposed public observations:

| State | Meaning | Available action |
| --- | --- | --- |
| unchecked / checking | Not verified in this session / check active | Wait or select |
| ready | Inspection passed and ID matches | Open, recheck, forget association |
| location_unavailable | Recorded directory missing or inaccessible | Recheck, locate archive |
| identity_mismatch | A different archive occupies the location | Locate correct archive |
| unsupported | Explicitly unsupported archive schema | Retain association; explain limitation |
| incomplete | Backend positively identified an unfinished managed archive | Retain; recovery guidance |
| integrity_issue | Positive manifest/file/SQLite consistency failure | Retain; no automatic repair |
| check_failed | Runtime, timeout, ambiguous I/O or unclassified failure | Retry check |
| reimport_required | Existing legacy association | Explicit new import |

A missing path does not prove that an external drive is disconnected. UI wording
must say location unavailable. Runtime errors are not evidence of corrupt data.
Ready means an existence/size inspection passed, not a full integrity hash check.
Existing page/body identity checks remain required even after a ready result.

### Read-only backend assessment contract

Add a focused opt-in machine command such as `assess`, leaving manual CLI and
existing inspect success responses compatible. Final command/result shape must
be specified and tested before coding its adapter. Return bounded typed states
and safe reason codes; never expose traceback text, absolute paths or messages.
Reuse managed inspection helpers and typed exceptions rather than duplicate
manifest rules or compare exception strings. Open SQLite read-only: never create
missing databases, migrate schemas, resume, publish a manifest or acquire a
writer operation merely to display status.

Distinguish root-location failure from a missing file inside an accessible
archive. Uncertain failures remain check_failed. An incomplete result is not
authorization to resume and must not manufacture an archive ID from a folder name.
Full hashing stays an explicit later action; no automatic startup hash scan.

### Recheck and reconnect completed archives

- Renderer supplies only a registered archive ID. Main owns the native picker
  and canonicalizes the chosen existing directory; cancellation changes nothing.
- Assess the candidate without modifying it. Require a completed matching
  database/manifest, file checks, and the exact registered archive ID.
- Reconnecting changes only the local association, after explicit confirmation.
  It does not move/copy files, delete the old folder or import an arbitrary archive.
- Equal IDs at multiple paths may be copies. Do not choose by modification time,
  title or path similarity. Require an explicit choice; reject conflicting local
  associations rather than silently merge them. ID equality is not authentication
  or proof that two independently modified copies are byte-identical.
- On save failure, retain the previous association. Preserve labels and existing
  compatible registry data; no registry schema bump solely for transient states.
- Snapshot the association generation for each check/read. Ignore late results
  after reconnect, forget, selection change or a newer check. Invalidate page/body
  cursors and caches on reconnect and reopen through the verified association.
- Serialize reconnect/promotion with active import and registry mutations. No
  directory watching, broad disk scanning or automatic path substitution.

### Pending-attempt reconciliation and recovery

Assess persisted attempts without automatically writing or resuming. An idle
pending record does not mean a subprocess is still running after restart.

| Observation | Policy |
| --- | --- |
| Valid completed destination | Offer explicit registration recovery after identity/conflict checks; do not copy again |
| Recognized incomplete destination | Offer Retry only at the original destination with the recorded source available; backend revalidates on resume |
| Destination absent | Explain unavailable location; never automatically recreate it on a potentially missing mount |
| Source absent | Preserve attempt and copied bytes; request restoration to the recorded source location |
| Foreign/corrupt/unsupported destination | Block resume; preserve all files and show a safe reason |
| No destination created yet | Explicit retry may bootstrap only after source/storage checks and confirmation of the exact destination |

Pending records currently lack a completed archive ID. Promotion must inspect
the backend job's provenance against the recorded attempt, not accept any ready
archive found at that path. If provenance cannot be established, require a new
explicit workflow instead of guessing. Define this evidence in milestone 1's
assessment contract. Do not bypass destination writer locks; lock conflicts on
explicit resume remain a separate busy/error result.

Do not support relocating unfinished imports, replacing their source paths, or
cleaning partial files in this slice. Existing backend recovery remains the only
writer for journal/copy/index/manifest state. Forget remains association-only;
pending-attempt removal and registry repair are deferred, not silent cleanup.

## Approach

Extend the existing Python service, main-owned registry/controller and narrow
preload APIs. Derive UI availability from read-only observations; mutate only
associations on confirmed reconnect or backend-inspected promotion. Use synthetic
fixtures and isolated userData throughout verification.

## Why this approach

It preserves the tested importer and its original-file guarantees, avoids a
second SQLite implementation in JavaScript, and keeps filesystem authority out
of the renderer. Small milestones isolate classification errors from recovery
writes. Missing drives and malformed archives stay visible instead of vanishing.

## Alternatives considered

1. Check or hash everything before showing the window: delays startup and causes
   excessive I/O on large/removable archives. Use queued, explicit observations.
2. Automatically scan disks and reconnect by name: private, expensive and prone
   to selecting another archive. Use a user-authorized picker and exact identity.
3. Reimport on every failure: duplicates large media and obscures recoverable
   registration failures. Reuse completed archives or resume known jobs safely.
4. Repair databases or relocate incomplete jobs now: crosses existing recovery
   invariants. Preserve data and defer until a separate migration design exists.

## Decision log

- Date: 2026-12-26 (local PST calendar date)
- Decision: Plan on docs/archive-recovery-plan from origin/main 03e7914,
  including the merged dependency security update.
- Reason: Picker/reader and security prerequisites are merged; worktree was clean.
- Tradeoff: No recovery functionality is delivered by this documentation branch.

- Date: Same planning session
- Decision: Read-only assessment, explicit same-ID reconnect, original-path-only
  incomplete resume, and explicit completed-attempt promotion.
- Reason: Availability checks must never cause an import, repair or deletion.
- Tradeoff: Some failures require restoring the original path or manual assistance.

## Expected files to change

Planning branch only:
- This document: detailed contract, scope, milestones and verification.
- docs/plans/electron-import-integration.md: link this follow-up without marking
  unimplemented milestones complete.

Future implementation, subject to focused inspection:
- src/archive/managed.py and CLI/protocol modules: typed read-only assessment,
  provenance and safe result/error serialization; no archive migration intended.
- src/electron/archiveService.js: bounded response validation and assessment calls.
- src/electron/archiveController.js / archiveRegistry.js: queued observations,
  authorized reconnect, safe promotion and mutation serialization.
- src/electron/main.js / preload.js: scoped IPC/lifecycle wiring if required.
- src/renderer/handleArchive.js / index.html and narrowly scoped CSS: states,
  recheck/reconnect actions and stale-response guards; no redesign.
- Focused Python/Node tests and tests/smoke/electron-import.cjs: recovery coverage.
- README.md / AGENTS.md and plans: actual behavior and verified limitations.

## Implementation steps

- [x] Inspect current controller, registry, service and backend inspection behavior.
- [x] Write this plan before implementation.
- [x] Milestone 1: specify/test typed assessment and pending provenance; add the
  read-only backend command and adapter without reconnect or recovery writes.
- [x] Milestone 2: add session observations, queued startup/on-demand checks and
  UI states. Preserve unchanged associations on any check failure.
- [ ] Milestone 3: add confirmed completed-archive reconnect with exact ID checks,
  atomic association update, serialization and stale-page invalidation.
- [ ] Milestone 4: add read-only pending reconciliation and explicit promotion or
  original-path retry with provenance checks; never auto-resume on startup.
- [ ] Run regression/synthetic desktop checks, review privacy and record actual
  CI/platform results before claiming completion.

## Verification plan

- Python: valid/moved complete archive, missing root, inaccessible root, missing
  original, wrong size, invalid SQLite, mismatched manifest, unsupported schema,
  recognized unfinished job, provenance mismatch and writer-lock conflict.
  Check outcomes without file/DB/manifest mutations or database creation. A full
  hash check must remain distinct from normal existence/size assessment.
- Node: unchanged registry after failed/cancelled checks; immediate unchecked
  listing; queue concurrency; runtime failure versus integrity result; reconnect
  same/different ID; duplicate-copy choice; atomic save failure; delayed responses
  after forget/reconnect; invalid IPC senders/arguments and path rejection.
- Recovery: backend complete before registry save failure; interrupted copy,
  indexing and manifest stages; missing source/destination; foreign database at
  recorded path. Assert no false-ready, repeated indexing, automatic retry,
  overwritten bytes or deletion. Existing unrelated/legacy files remain unchanged.
- Desktop: synthetic import, restart, unavailable location, failed reconnect,
  valid reconnect and reopening without source, pending recovery and preserved
  source/archive bytes. Exercise desktop/narrow states with isolated userData.
  Renaming a temporary directory simulates absence, not real drive disconnect.
- Run npm test, python3 -m unittest discover, npm run test:desktop where a GUI
  exists, and git diff --check. Remote macOS/Windows/Linux results, native picker
  checks, real removable storage/exFAT, permission behavior and power-loss testing
  must be reported separately. No 20 GB scalability claim without measurement.
- Planning branch: inspect Markdown links and diff; confirm documentation-only
  changes. No runtime tests are needed or claimed for this planning-only change.

## Open questions

- Milestone 1 fixes bounded assessment fields and path-match evidence. Legacy
  pending attempts have no unique backend attempt token; matching recorded paths
  alone must not authorize later promotion. Resolve stronger evidence or an
  explicit alternative workflow before milestone 4.
- Which backend failures can be classified reliably across Windows/macOS/Linux?
  Preserve check_failed for uncertain cases rather than promise precision.
- Registry corruption backup/repair, volume identity, network shares, untrusted
  path/symlink races, Windows long paths and multi-app-instance registry writes
  need separate designs. Inspection is not an adversarial sandbox guarantee.
- When should users request full hash verification? It may run for hours and
  needs a later progress/cancellation contract, not an automatic startup scan.

## Changes made

Created this scoped recovery plan and linked it from the Electron integration
plan in the planning branch. Milestone 1 subsequently adds read-only assessment,
typed shared inspection, a validated service adapter and synthetic tests. No UI,
registry, archive schema or private export changes.

## Verification

The original planning branch checked documentation only. Milestone 1 verification
results are recorded below; no remote CI or device coverage is inferred from them.

## Risks / follow-ups

Filesystem availability can change immediately after a check; reads must still
validate identity and report failures. Existing inspection has inventory I/O and
memory costs. Reconnection cannot repair lost files or prove backup integrity.
Keep progress/cancellation, drag/drop, media playback, packaging and actual
removable-drive durability as separate follow-ups.

## Implementation log

### Windows provenance comparison fix plan

- Goal: fix sourceMatches=false in both Windows Node round-trip CI jobs for
  a10f15d (run 52058411505), while archive readiness itself passed.
- Branch: fix/windows-assessment-paths from unmerged feature/archive-assessment.
  Keep this fix separable; do not branch from main and lose milestone 1.
- Plan/approach: retain lexical normcase/normpath comparison first. On Windows
  only, if it differs, use Python os.path.realpath(expected, strict=True) and
  compare its canonical result with the recorded path. Catch resolution errors
  and return false. Never infer a long name by replacing ~1 text.
- Why: Python inventory Path.resolve expands Windows MS-DOS 8.3 aliases; Node's
  non-native realpathSync walks symlinks but preserves ordinary path segments.
  GitHub runner temporary roots can use short names. Current normpath/normcase
  cannot expand them. This mechanism explains the Windows-only source mismatch;
  exact private runner paths were not logged. Add a native short-path fixture to
  verify the mechanism on Windows rather than claim a host-only reproduction.
- Contract clarification: source contents are never opened. The Windows fallback
  may query source directory metadata to resolve an existing alias; canonical
  lexical matches do not need source access. Missing/inaccessible noncanonical
  aliases remain unmatched. No source writes, schema/protocol or UI changes.
- Alternatives: change only the test to native realpath (leaves existing picker
  records affected); always resolve every source (adds unnecessary I/O and breaks
  offline expectations); guess 8.3 names or strip arbitrary prefixes (unsafe).
- Expected files: assessment.py, test_archive_assessment.py, Node round-trip test
  comments/coverage, README.md, AGENTS.md and this plan. Controller/registry and
  wire shape remain unchanged.
- Verification: lexical matches without filesystem calls, Windows 8.3 fallback,
  different directories, missing/permission failures, unchanged archive snapshots,
  real Windows GetShortPathNameW fixture when supported, Python/Node regressions
  and diff check. Native Windows result requires a later authorized push.
- References: https://docs.python.org/3/library/os.path.html#os.path.realpath
  and the installed Node 24 fs.realpathSync implementation (symlink walk).
- Changes made: assessment.py now uses a lexical-first _paths_match helper with
  strict Windows realpath fallback. Python tests cover matching/mismatching aliases,
  unavailable metadata, no-access canonical matches and unchanged POSIX behavior.
  A Windows-only GetShortPathNameW fixture exercises an actual alias when the
  host volume supports one. The Node round-trip still uses the controller's
  non-native fs.realpathSync input, not a test-only native-path workaround.
- Verification: python3 -m unittest discover: 122 tests, 120 passed, 2 skipped
  (Windows API fixture on macOS; existing case-distinct filename limitation).
  npm test on Node 24: all 24 passed. git diff --check passed. README/AGENTS
  clarify directory-metadata-only fallback and missing-alias behavior. No archive,
  registry or schema writes added; no commit/push or new remote CI run yet.
- Risks/follow-ups: run the unchanged Node round-trip and native alias fixture in
  Windows CI. No actual runner source strings were published, so 8.3 expansion is
  the source-level mechanism addressed here, not a claim of logging the precise
  prior runner alias. Noncanonical offline aliases remain false by design; lexical
  canonical matches still work after source removal. Source matching is evidence,
  never authority for automatic recovery or promotion.

### Milestone 1 contract (feature/archive-assessment)

- Goal/plan: add read-only Python `assess` and its trusted main-process adapter,
  with focused tests before any UI/reconnect/promotion writes. Base: main c59f3d4.
- Approach: reuse typed managed inspection helpers; keep existing inspect/import
  success schemas and manual commands unchanged. Add a separate assessment module
  rather than duplicate manifest checks or expand the UI controller now.
- Wire: protocol v1 command `assess destination`, optional `--expected-archive-id`
  and `--expected-source` (trusted main only). Fixed result keys: state, reason,
  archiveId, summary, provenance. Summary is the existing four-field counts/ID
  object only when ready. Identity is otherwise null except recognized incomplete
  archives or identity mismatch. Provenance is null unless expected-source was
  supplied and a ready/incomplete managed identity was inspected; then it contains
  boolean sourceMatches and destinationMatches, comparing recorded absolute paths
  to expected source and assessed destination. No raw paths/job diagnostics cross
  the protocol. Matching paths are evidence, not unique attempt authentication:
  records lack a stored controller-attempt token, so automatic promotion remains
  forbidden. Later promotion must resolve this limitation explicitly.
- States/reasons: ready/inspection_passed; location_unavailable/location_missing,
  location_inaccessible or location_not_directory; unsupported/unsupported_schema
  or not_managed; incomplete/import_incomplete; identity_mismatch/archive_id_mismatch;
  integrity_issue/invalid_database, invalid_metadata, manifest_mismatch,
  manifest_missing, original_missing, original_size_mismatch or unsafe_archive_path;
  check_failed/io_error, database_unavailable, archive_busy or unexpected_error.
  Expected negative observations are successful assessment responses, not CLI
  failures. Invalid arguments/runtime/transport remain errors. Cap assess at 4 KiB
  including envelope/newline on both ends; default adapter read timeout unchanged.
- Read-only invariant: assessment uses SQLite mode=ro plus immutable=1 to avoid
  sidecar/recovery writes; refuse nonempty WAL/rollback journals and observe DB
  identity/size/mtime plus sidecars before/after. Concurrent changes yield a failed
  check, not a readiness guarantee. This is not a lock or adversarial race-proof
  snapshot. Do not use immutable reading to ignore a live WAL. No writer lock,
  migrations, filesystem repair, full hashing, source contents or registry access.
- Why: typed outcomes preserve ambiguous errors without parsing exception strings;
  upstream checks stay shared with inspect. Alternatives: exception-string matching
  is brittle; normal SQLite ro can create sidecars in WAL mode; eager hashing is
  expensive and outside this slice.
- Expected files: src/archive/assessment.py, managed.py, protocol.py, __main__.py,
  __init__.py; src/electron/archiveService.js; focused Python and Node adapter tests;
  README.md, AGENTS.md and this plan. No renderer/controller/registry changes.
- Verification: valid/moved/incomplete archives, missing/inaccessible locations,
  unsupported/foreign/corrupt DBs, missing/mismatched files/manifest, provenance,
  active journal/concurrent changes, sanitized protocol, malformed/contradictory
  adapter responses, caps/timeouts and real Python round trip. Snapshot archive
  contents before/after assessment. Run existing Python/Node regressions and diff
  checks; no GUI/device or remote CI claim without an actual run.

- Planning only: inspected registry/controller/service, managed inspection,
  machine error handling and existing controller tests; recorded gaps above.

### Milestone 1 implementation and verification

- Added src/archive/assessment.py for fixed-shape sanitized observations, absolute
  argument checks, identity/path-match evidence, immutable read-only SQLite and
  journal/database-change guards. Only expected source path text is compared;
  source exports are never opened by assessment.
- Extracted typed managed identity/completion helpers in managed.py so assessment
  and existing inspect share manifest and original-file checks. Existing inspect,
  import/resume and message/body response schemas remain unchanged.
- Added public Python assess_archive and manual/machine assess CLI, protocol v1
  with a 4096-byte response cap. Expected negative observations exit successfully;
  invalid arguments use the existing sanitized failure envelope.
- Extended archiveService.js with trusted assess(), exact state/reason/key/count
  validation, request-bound identity/provenance checks, existing timeout semantics
  and its own 4 KiB transport cap. No preload/IPC/controller/renderer wiring added.
- Added 19 synthetic Python tests and 4 Node tests plus real Python round-trip
  assertions. Coverage includes moved/missing/incomplete archives, original and
  manifest failures, unsupported/foreign/corrupt DBs, actual uncheckpointed WAL,
  simulated permissions/concurrent changes, unchanged bytes/mtimes/entries,
  unsafe paths, sanitized output and malformed/oversized/timed-out responses.
- Initial Node round-trip expectation exposed macOS /var versus /private/var
  aliasing. The test now supplies fs.realpathSync(source), matching the existing
  controller's canonical persisted path contract; assessment does not resolve or
  read missing source folders to guess equivalence.
- Final python3 -m unittest discover: 117 tests, 116 passed, 1 skipped for host
  case-distinct filename support. npm test on bundled Node 24: all 24 passed.
- Existing npm run test:desktop passed with 205 synthetic messages and isolated
  userData, covering real Electron import, paging, long text and source-independent
  restart. This is existing-flow regression coverage, not a new assessment UI test;
  native dialog responses remain mocked. No personal data used.
- README/AGENTS document API usage, states, readonly policy, canonical source paths,
  and the limits of path-match evidence and existence/size readiness.
- git diff --check passed. No commit/push or remote CI run performed for this task.
  Native Windows GUI, real exFAT/removable devices, power-loss safety and 20 GB
  performance remain unverified. Next milestone is session observations/UI states,
  not automatic recovery or promotion.
