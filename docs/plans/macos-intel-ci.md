# macOS Intel CI Runner Fallback

## Problem

Both macOS jobs in UI commit f8c917a were cancelled before execution on two
attempts of Actions run 50923381844. GitHub annotations report hosted runner
acquisition failure and macOS arm64 capacity constraints, not a test failure.

## Current behavior

The matrix uses macos-latest (arm64), Windows and Ubuntu with Python 3.12/3.13.
Windows/Ubuntu pass; macOS has no completed result for this UI commit.

## Proposed approach

Change only the macOS matrix label to macos-15-intel. Keep all six combinations,
commands, permissions and test coverage otherwise unchanged. Commit and push
the scoped change, then inspect the new run. No application code changes.

## Why this approach

GitHub's current standard runner list explicitly supports macos-15-intel.
An Intel pool avoids the reported arm64 capacity constraint while retaining
native macOS coverage. It does not guarantee capacity or validate Apple Silicon.

## Alternatives considered

1. Rerun macos-latest again: two attempts already failed runner acquisition.
2. Choose macos-15 without the Intel suffix: still uses the arm64 pool.
3. Remove macOS or add a self-hosted/paid runner: loses coverage or adds setup
   and cost beyond this task.

## Decision log

- Date: 2026-12-21
- Decision: Branch fix/macos-intel-ci from feature/electron-import-ui at f8c917a.
- Reason: The UI branch is not yet on main and is the commit needing validation.
- Tradeoff: Dependent branch; review against feature/electron-import-ui. Intel
  success must not be described as ARM64 or native GUI/exFAT verification.

## Expected files

- .github/workflows/archive-tests.yml: replace one runner label and explain why.
- docs/plans/macos-intel-ci.md: rationale, verification and actual outcome.

## Implementation steps

- [x] Confirm supported Intel label and inspect cancelled job annotations.
- [x] Change label and check the diff.
- [ ] Commit/push and check the new CI result.

## Verification plan

Confirm the matrix still contains six jobs, both Intel Python jobs actually
execute, and Python/Node steps pass. Check Windows/Ubuntu regressions and
git diff --check. Do not rerun local application tests for a label-only change;
remote CI is the relevant verification.

## Open questions

Will the Intel pool have capacity? When should ARM64 coverage be restored or
added separately once capacity stabilizes?

## Risks / follow-ups

Pinning macOS 15 requires future runner lifecycle maintenance. Intel coverage
does not replace ARM64 coverage. Existing dependency advisories and GUI/device
validation remain separate work.

## References

- https://docs.github.com/en/actions/reference/runners/github-hosted-runners
- https://github.com/elllaPark/chat-archive/actions/runs/50923381844
