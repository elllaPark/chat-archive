# AGENTS.md

## Project Overview

This is a local Electron desktop app for archiving exported KakaoTalk chat data. Python parses TXT/CSV transcripts into a verified managed archive (original files plus SQLite), and a sandboxed Electron renderer displays bounded chat pages.

Treat the directory containing this file as the project root.

Do not touch unrelated files outside this project. A parent directory may also be a Git repository, but this app has its own nested Git repo.

## Project Structure

```text
src/
  electron/
    main.js        # Electron main process, IPC, archive indexing
    preload.js     # Context bridge APIs exposed to renderer
  parser/
    chatParse.py   # KakaoTalk text parser
    main.py        # CLI wrapper around parser
  renderer/
    index.html     # Main app UI
    handleArchive.js
    dropDownSearch.js
    chat.css
    style.css
    img/           # UI icons
local-data/        # Ignored local/private imports and generated data
```

## Commands

Install dependencies:

```bash
npm ci --ignore-scripts
npm run setup:electron
```

Use Node 24 (see .nvmrc and package engines). Electron is pinned to 45.8.2;
its npm package lazily installs the binary, rather than using postinstall.
Restore the official binary if `npm start` reports a missing app bundle:

```bash
npm run setup:electron
```

Start the desktop app:

```bash
npm start
```

Run the parser manually:

```bash
python3 src/parser/main.py <input.txt> <output.json>
```

Run Python parser/archive/protocol tests with `python3 -m unittest discover`.
Run main-process Python adapter tests with `npm test` (Node 24+, Python 3.12+).
Run full `npm audit --audit-level=moderate`, including development dependencies:
Electron is a desktop runtime even though it is listed under devDependencies.
Do not suppress findings or use audit fix --force without a scoped migration plan.
Run optional native desktop smoke tests with `npm run test:desktop` in a GUI session.
They use synthetic exports and temporary userData; native picker responses are mocked.
`CHAT_ARCHIVE_PYTHON` may specify a trusted development Python executable.
Do not claim Windows/exFAT verification from host-only tests; report actual CI/device results.

## App Flow

1. Renderer invokes `archivesAPI.add()` with no path arguments.
2. Main selects source/storage folders using native dialogs and confirms the UUID destination.
3. `archiveController.js` persists a pending attempt via `archiveRegistry.js`.
4. `archiveService.js` runs Python managed import and independently inspects completion.
5. Atomically register the completed archive in userData/archive-registry.json.
6. Renderer opens by archive ID and reads at most 100 messages per page.
7. Long text uses a separate bounded body viewer. Failed imports remain available for explicit retry.

Originals/SQLite live in the chosen destination, not userData. Legacy config.json
and caches stay untouched and appear as reimport-required entries. Forget only
removes the association; it never deletes archive data. Source exports are retained.

The managed Python backend under `src/archive/` separately preserves verified
originals and a SQLite index. `src/electron/archiveService.js` is a main-only
subprocess adapter for import/resume/inspect and bounded message/body queries.
The adapter is now connected through scoped main-frame-only IPC. Keep manual CLI compatibility;
`python3 -m archive --machine ...` opts into protocol v1 (set PYTHONPATH=src).
See `docs/plans/electron-import-integration.md` for protocol limits and milestones.
Read-only `service.assess(destination, { expectedArchiveId, expectedSource })`
and Python `--machine assess` remain main/backend-only path APIs. Session-only
availability uses archiveAvailability.js: one startup assessment at a time,
selected archive priority, import exclusion and stale-association invalidation.
Renderer gets states/revision from list(), revision-only onAvailability events,
and ID-only check(). Never persist transient observations or automatically retry
imports. Only ready observations may open; message/body reads still validate the
archive. Failed reads clear stale content and recheck without auto-reopening.
See `docs/plans/archive-status-and-recovery.md` for its fixed 4 KiB response,
typed observations and non-writing SQLite policy. Prefer canonical recorded
source paths. Windows-only mismatch fallback may resolve existing 8.3 aliases
using directory metadata, never source contents; unresolved aliases stay unmatched.
Canonical lexical matches require no source access. Provenance booleans are not authority to resume
or promote a pending import. Do not auto-repair, recreate missing destinations,
or equate ordinary existence/size readiness with full hash verification.
Never expose executable settings, arbitrary paths, SQL, or the adapter itself to
renderer code. Cursors are validated positions, not filesystem authorization.

## Data Model

Current parsed message shape:

```json
{
  "timestamp": "YYYY-MM-DD HH:mm",
  "sender": "name",
  "content": "message text",
  "time_of_day": "morning|afternoon|evening|night",
  "season": "spring|summer|fall|winter"
}
```

Use `content` for message text in new code. Some older generated files may use `text`; compatibility code may read both, but new parser output should stay consistent.

## Privacy And Data Safety

This app handles private chat history, photos, and videos.

Agents must:

- Do not commit private KakaoTalk exports, photos, videos, generated parser output, or Electron cache files.
- Keep private/local data in `local-data/` or outside the repo.
- Avoid logging message contents unless explicitly needed for debugging.
- Prefer counts, filenames, and metadata over raw chat content in summaries.
- Do not delete, move, or upload user chat/media data without explicit permission.

## Git And Ignored Files

Expected source files are under `src/`, plus `package.json`, `package-lock.json`, `.gitignore`, and docs such as this file.

Ignored/generated items include:

- `node_modules/`
- `.DS_Store`
- `__pycache__/`
- `Talk_*.txt`
- `ex*.json`
- `*.tmp.json`
- `local-data/`
- `archives/`
- `config.json`
- `dist/`
- `build/`

## Coding Guidelines

### Electron

- Keep privileged filesystem and OS access in `src/electron/main.js` or `src/electron/preload.js`.
- Do not expose broad arbitrary filesystem access to the renderer.
- Prefer narrow IPC methods with specific purposes.
- Use `path.join` for filesystem paths.
- Keep registration under Electron `app.getPath('userData')`; managed archive data stays in the user-chosen destination.

### Preload

- Expose only the APIs the renderer needs through `contextBridge`.
- Keep API names stable under `window.archivesAPI` and `window.electronAPI` unless updating all call sites.
- For drag/drop file paths in modern Electron, prefer safe preload helpers rather than relying on renderer-side `file.path`.

### Renderer

- Keep DOM rendering and UI state in `src/renderer/*.js`.
- Preserve the KakaoTalk-like chatroom feel.
- Ensure long messages wrap and do not create horizontal scrolling.
- Avoid large visual redesigns unless requested.

### Parser

- Preserve UTF-8 support.
- Preserve Korean and English KakaoTalk export support.
- Keep parser output deterministic.
- When changing output schema, update renderer code at the same time.
- Be careful with large exports; avoid unnecessary full-data duplication when practical.

## Known Issues

- Drag/drop is intentionally not connected yet; never restore renderer-side `File.path` or arbitrary path IPC.
- Media files are not yet linked to `"Photo"` or `"Video"` messages.
- Relocation, pending-attempt reconciliation, search/date navigation, progress and cooperative cancellation remain pending.
- Automated Python and adapter tests exist; native GUI workflows still need separate verification.

## Verification Checklist

After changing import/indexing behavior:

1. Run `npm start`.
2. Add a folder through the native picker.
3. If touched, test drag-and-drop import.
4. Confirm registrations/pending attempts in userData/archive-registry.json; do not modify legacy config.json.
5. Confirm the chosen destination contains verified originals, archive.sqlite and manifest.json.
6. Confirm messages render in the app.
7. Restart the app and confirm the latest archive can reopen.
8. Verify retries after failure, safe forget, bounded paging/full text and external-navigation/IPC rejection.

After changing parser behavior:

1. Run:

```bash
python3 src/parser/main.py <sample.txt> /private/tmp/parser-output.json
```

2. Confirm JSON is valid.
3. Confirm message count is plausible.
4. Confirm timestamps sort correctly.
5. Confirm Korean AM/PM conversion works.
6. Confirm renderer still displays parsed messages.

After changing UI/CSS:

1. Run `npm start`.
2. Check the main chat view.
3. Check long messages.
4. Check narrow window sizes.
5. Confirm icons still load from `src/renderer/img/`.

## Do Not Touch Unless Asked

- `node_modules/`
- `local-data/`
- Electron `userData` archive cache
- Large/private KakaoTalk exports
- Parent-folder files outside this project

## Pre-Implementation Documentation Rule

Do not make implementation code changes until the plan, rationale, alternatives, and expected files to change have been written first. For small tasks, this can be brief and included in the working update before editing. For larger, risky, architectural, or multi-step tasks, update `PLANS.md` or a file under `docs/plans/` before implementation. Documentation-only tasks may update documentation directly, but still summarize the intent and expected files first.

## Branch Workflow

Do not work directly on `main`. Before making changes, create a task branch from a clean `main` branch using one of these naming patterns:

- `feature/[short-task-name]` for new features
- `fix/[short-task-name]` for bug fixes
- `refactor/[short-task-name]` for refactoring
- `docs/[short-task-name]` for documentation changes

After finishing a task, summarize the branch name, changed files, and how to review the diff.

## Documentation Workflow For Every Task

For every task in this repository, document the work using the following structure in the final response. For larger work, also use the same structure in a planning document before implementation.

### Goal

Briefly describe the user request and what problem is being solved.

### Plan

Explain the implementation plan before editing code. For simple tasks this can be short; for multi-step tasks it should name the main steps and expected files or areas affected.

### Approach

Explain the chosen implementation strategy.

### Why this approach

Explain why this approach fits the current codebase, architecture, privacy constraints, and current project maturity.

### Alternatives considered

List at least one or two other possible approaches and explain why they were not chosen.

### Changes made

List the files changed and summarize what changed in each file.

### Verification

List tests, build commands, parser runs, manual checks, or limitations. If verification could not be run, say why.

### Risks / follow-ups

Mention risks, tradeoffs, migration concerns, cleanup work, or future improvements.

## Planning Documents

For large, risky, architectural, or multi-step tasks, create or update a planning document before implementation. Use `PLANS.md` or a file under `docs/plans/`.

Planning documents should include:

```markdown
## Problem
What are we trying to solve?

## Current behavior
How does the system currently work?

## Proposed approach
What implementation path will be taken?

## Why this approach
Why is this approach appropriate?

## Alternatives considered
What other approaches were considered?

## Decision log
- Date:
- Decision:
- Reason:
- Tradeoff:

## Implementation steps
- [ ] Step 1
- [ ] Step 2
- [ ] Step 3

## Verification plan
How will we know this worked?

## Open questions
What is still unclear?
```

Use `docs/decisions/0000-template.md` when recording reusable architecture or product decisions. Create numbered decision records under `docs/decisions/` when a decision is likely to matter beyond the current task.
