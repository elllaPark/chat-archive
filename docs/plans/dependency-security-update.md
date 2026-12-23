# Dependency Security Update

## Goal

Recheck dependency advisories and update the desktop runtime without weakening
the sandbox, changing archive schemas or touching personal data.

## Problem

The 2026-12-22 npm audit reports four vulnerable packages: electron (high),
extract-zip (high), http-cache-semantics (high) and semver (moderate). These are
the desktop runtime/download tree, even though npm classifies them as development
dependencies. An omit-dev audit alone is not meaningful for this desktop app.

## Current behavior

Main at 7a3af11 includes the picker/managed reader and Intel macOS CI fallback.
Lockfile/runtime: electron 37.2.5, playwright 1.66.1, @electron/get 2.0.3,
extract-zip 2.0.1, http-cache-semantics 4.2.0, semver 6.3.1/7.7.2.
CI selects Node 20 through setup-node@v4 and only runs dependency-free Node tests;
it does not install/audit the lockfile. The GUI smoke test uses require('electron')
as its executable path and assumes the binary was downloaded at install time.

## Plan

Record the baseline and migration risks, update only necessary dependencies and
runtime setup, then run clean installation, full audit, Python/Node regression
tests and isolated native Electron smoke tests. No commit/push without request.

## Proposed approach

- Pin electron to stable 45.8.2, the current official latest stable release.
  Inspect the resulting download dependency tree and use compatible targeted
  transitive updates only if any advisory remains; do not use audit fix --force.
- Use Node 24 for development/CI (available locally as 24.22.3); Electron's npm
  package requires Node >=22.12. Add .nvmrc and package engines to make this explicit.
- Electron 42+ lazily downloads its binary on first CLI use, rather than npm
  postinstall. Verify its official install-electron command and expose an explicit
  setup command if needed for Playwright's executablePath. Adapt tests only to
  the documented installation API, not private package internals.
- Keep sandbox/contextIsolation enabled and nodeIntegration disabled. Electron
  45 removes events/timers/url shims and Buffer globals from sandboxed preload;
  ours only requires electron and uses ipcRenderer instance methods, so no
  application rewrite is expected. Verify actual preload/IPC behavior in the GUI.
- Update setup-node to the current official v7, use Node 24, disable implicit
  package caching and install the lockfile with npm ci --ignore-scripts before
  a full npm audit --audit-level=moderate and Node tests. Binary installation and
  native GUI smoke remain explicit local steps, not an assertion of CI GUI coverage.
- Preserve Playwright's existing declared version unless compatibility testing
  shows a concrete need. Leave parser/importer/UI behavior unchanged.

## Approach

Use an explicit maintained runtime upgrade plus regenerated lockfile. Treat
binary setup and test-runtime migration as part of the same compatibility change.

## Why this approach

A maintained major includes current Chromium/Node and Electron security fixes;
staying on EOL 37 or choosing EOL 42 just because it clears known audit ranges is
not a sustainable runtime policy. Existing GUI and data-preservation smoke tests
let us measure migration behavior without using private exports.

## Alternatives considered

1. Upgrade only within 37.x: remains unsupported and misses later fixes.
2. Use Electron 42.11.18: newer patches exist but its support ended 2026-10-20.
3. Force transitive overrides/suppress audit findings: risks incompatible
   install code and hides runtime exposure; prefer the maintained upstream tree.
4. Upgrade every dependency: unnecessary churn; scope to the vulnerable runtime
   and the Node/install/test setup it requires.

## Decision log

- Date: 2026-12-22
- Decision: Branch fix/dependency-security-update from origin/main 7a3af11.
- Reason: All prior UI/runner work is merged and the worktree was clean.
- Tradeoff: Electron 37 -> 45 is a major compatibility migration requiring GUI tests.

- Date: 2026-12-22
- Decision: Target electron 45.8.2 and Node 24, not a prerelease or EOL branch.
- Reason: npm latest and official stable/support pages agree; bundled local Node
  24.22.3 avoids changing the user's system-wide Node installation.
- Tradeoff: Developers on Node 20 must switch versions; Electron installation is lazy.

## Expected files to change

- package.json/package-lock.json: maintained Electron, engine/setup commands and resolved tree.
- .nvmrc: Node 24 development baseline.
- .github/workflows/archive-tests.yml: Node setup, reproducible install, full audit gate.
- tests/smoke/electron-import.cjs: documented binary setup/compatibility assertions if needed.
- README.md/AGENTS.md: install/runtime requirements, audit result and validation limits.
- This plan: decisions, implementation log and measured results.

## Implementation steps

- [x] Recheck audit, actual dependency tree, stable releases and migration notes.
- [x] Upgrade runtime and align Node/install/test setup.
- [x] Run clean install/audit, regression and GUI tests; review changed dependency tree.
- [x] Document results and remaining platform/release limits.

## Verification plan

Run npm ci --ignore-scripts and full npm audit, inspect npm ls for the affected
packages and npm engine warnings. Explicitly install/verify the Electron binary,
run npm test, python3 -m unittest discover, npm run test:desktop using synthetic
exports/temporary userData. Verify actual runtime version and sandbox settings,
pagination/body reassembly/restart/source preservation and desktop/narrow views.
Run git diff --check and inspect lockfile scope. Native Windows/Intel CI requires
a later authorized push; full audit 0 means no currently reported findings, not
proof of absence of vulnerabilities. No packaged installer is produced here.

## Open questions

Resolved locally: `require('electron')` still returns its executable path and
downloads lazily, but an explicit setup:electron command prepares it before GUI
tests. No overrides or separate transitive patches were needed; the upstream
tree removes the reported vulnerabilities. Remote platform CI remains pending.

## Risks / follow-ups

Native OS dialogs, packaging, Windows GUI and real exFAT remain separately
unverified. Future advisories require continued patching. Security checks must
not be disabled to make a migration test pass.

## References

- https://releases.electronjs.org/
- https://releases.electronjs.org/schedule
- https://www.electronjs.org/docs/latest/breaking-changes
- https://github.com/actions/setup-node

## Implementation log

- 2026-12-22: Rechecked baseline; four vulnerable packages confirmed by full npm
  audit. Read supported releases and preload/installer migration notes before edits.
- Pinned electron 45.8.2; kept playwright 1.66.1 unchanged. Resolved @electron/get
  5.1.1, @electron-internal/extract-zip 1.0.11 and semver 7.8.6. Legacy extract-zip,
  got/global-agent and http-cache-semantics were removed with the old runtime tree.
  No forced overrides, audit suppression or security-setting changes.
- Added Node >=24 engines/.nvmrc and setup:electron. CI now selects Node 24 via
  setup-node@v7 with automatic caching disabled, runs npm ci --ignore-scripts,
  and audits the full dependency tree at moderate-or-higher before Node tests.
- Verified clean npm ci --ignore-scripts on bundled Node 24.22.3, then full npm
  audit --audit-level=moderate: exit 0, zero reported vulnerabilities. npm ls
  confirms the intended versions and absence of old vulnerable packages. The
  system-wide Node installation was not changed.
- Official install-electron successfully downloaded the 45.8.2 binary. Added
  smoke assertions that the running Electron version matches the pinned package,
  sandbox/contextIsolation are true and nodeIntegration is false on both launches.
- npm test: all 20 Node tests passed. python3 -m unittest discover: 98 tests,
  97 passed, 1 skipped for case-distinct filenames on this host filesystem.
- npm run test:desktop: passed on local macOS using real Electron 45.8.2,
  synthetic 205-message input and isolated userData. Existing import/pagination,
  UTF-8 chunk reassembly, restart without source, retained originals/legacy data,
  stale-response checks and narrow layout checks passed. Native dialog responses
  are mocked, so actual OS picker/Windows GUI/real exFAT remain unverified.
- README/AGENTS now describe Node 24, explicit binary setup, reproducible installs
  and the dated zero-audit result. No archive schema or application behavior edits.
- git diff --check passed. Reviewed desktop/narrow smoke screenshots: chat text,
  archive sidebar and page controls render without unexpected overlap.
  Remote CI, packaged distribution and future advisories are not covered by
  these host-only results. No commit or push performed.
