# Windows Inventory CI Fix

## Problem

Windows CI rejects unchanged source files during inventory. Failed test setup then leaves SQLite connections open, causing secondary WinError 32 cleanup failures.

## Current behavior

Inventory compares cached `DirEntry.stat()` identity with `Path.lstat()` identity. Windows DirEntry metadata sets device/inode to zero, unlike a path stat. `CopyTests` closes its database only in tearDown, which does not run when setUp fails.

Evidence: portability commit c20afde, Actions run 45533256323, Windows Python 3.12 and 3.13. Detailed logs show inventory failures at storage.py:160 and locked journal.sqlite during cleanup. Python documents the DirEntry limitation at https://docs.python.org/3.12/library/os.html#os.DirEntry.stat.

## Proposed approach

Use fresh non-following path stats for both inventory snapshots. Keep device, inode, size and nanosecond-mtime comparisons intact. Register connection cleanup immediately after every CopyTests connection creation, including replacements. Add a host-independent regression that simulates Windows DirEntry identity and a setup-failure cleanup test.

## Why this approach

Consistent metadata APIs fix the false positive without weakening source-change or link detection. unittest cleanups run even after setup fails and run before temporary-directory cleanup in reverse registration order.

## Alternatives considered

1. Ignore inode/device mismatches on Windows: weakens replacement detection unnecessarily.
2. Skip failing Windows tests or suppress cleanup errors: hides the underlying issue.

## Decision log

- Date: 2026-12-17
- Decision: Create fix/windows-inventory-ci from feature/portable-archive-storage.
- Reason: The failing backend is not yet on main.
- Tradeoff: Dependent branch; compare against portability, not main. Preserve the untracked Electron plan without including it in this fix.

## Expected files

- src/archive/storage.py: consistent fresh stat snapshots.
- tests/test_archive_storage.py: Windows metadata regression.
- tests/test_archive_copying.py: exception-safe connection cleanup and regression.
- docs/plans/windows-inventory-ci.md: plan, implementation log and verification.

## Implementation steps

- [x] Inspect CI logs and create a scoped branch.
- [x] Add regression tests and confirm the metadata test fails before the fix.
- [x] Fix snapshot collection and connection lifecycle.
- [x] Run targeted and full tests; inspect diff.

## Verification plan

Run targeted inventory/copy tests then python3 -m unittest discover. Preserve existing changing-source and symlink tests. Native Windows confirmation requires a pushed branch and CI run; do not claim it passed based on macOS simulation. No private exports needed.

## Open questions

Does Windows reveal any additional failures after inventory succeeds? Confirm in CI after a separately authorized commit/push.

## Risks / follow-ups

One extra metadata syscall per entry is intentional. Source mutation after inventory remains covered by copy-time checks. Real exFAT is still unverified.

## Implementation log

- Wrote plan before implementation. No production data or Electron files will be changed.
- Reproduced the inventory false positive using synthetic DirEntry metadata with zero identity; independently reproduced the open connection after setUp failure. Corrected the synthetic path to match scandir's resolved source path before validating the inventory failure.
- Switched the initial snapshot to Path.lstat(), preserving all four comparison fields. Registered bound connection-close cleanups immediately, including replacement connections; removed tearDown-only cleanup.
- Targeted inventory/copy suite: 27 tests, 26 passed, 1 skipped. Full suite: 85 tests, 84 passed, 1 skipped (host cannot create case-distinct filenames). Existing source-change/link protection tests remain enabled.
- git diff --check passed. Windows runner and actual exFAT have not been rerun; no commit or push performed by this task.
