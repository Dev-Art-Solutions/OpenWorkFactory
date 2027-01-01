# UPG-01 — execution evidence: Archon pinned to `dev` 8e8441f, Bun 1.5.0

- **Status:** PASS. Local checks, and CI run 53208809593 with both jobs green.
- **Why:** owner order 2027-01-01: "обнови upstream-а, за да изчистим уязвимостите", and after being told that the fix exists only on Archon `dev`, which is unreleased, and needs Bun 1.5.0: "да, закрепи dev и мини на Bun 1.5.0". The plan prefers a released commit (`reference/02-upstreams.md`). This pin is an owner exception to that rule. Move it to the next Archon release.
- **Branch / tested commit SHA:** integration branch `owf/archon-dev-8e8441f`, fast-forwarded to `main`.
- **Changed behavior:**
  - Archon moves from v0.21.2 (`4a6c25c`) to `dev` `8e8441fbf065b93f04fc7e9f5ed6f8bfef15d0ef`. Upstream changed 3153 files between the two.
  - Pull request delivery uses the forge operation `pr.edit` (upstream #8625 replaced `pr.edit-body`). The request carries the evidence head that delivery has already checked against the pull request.
  - Bun 1.5.0 everywhere OWF pins it: CI, the docs, the doctor tests and the install tests.

## How it was made

1. `scripts/upstream-update.sh --id archon --commit 8e8441f…` produced two commits:
   - a pristine commit with the upstream tree byte for byte. It is the new `baselineCommit`.
   - a reapply commit with OWF's changes (344 files). Only 3 of those files were also changed upstream: `.archon/architecture.md`, `scripts/check-package-edges.ts` and `bun.lock`. The only conflict was `bun.lock`. It was resolved by taking upstream's lockfile and letting `bun install` add the factory workspaces, which added 111 lines.
2. A separate commit moves OWF to `pr.edit` and to Bun 1.5.0.
3. A separate commit formats 3 factory files with Biome 2.6.12, upstream's new pin, so that `validate:format` passes.
4. A separate commit updates tests that hard-coded the old pins: `verify-upstreams.test.sh` and `owf-install.test.sh` now read the pins from the manifests. The durable-workflow smoke now expects upstream's "Needs attention" wording.

## Vulnerabilities (`bun audit` + `scripts/supply-chain-report.ts`)

| | Factory runtime (crit / high / mod / low) | Elsewhere (crit / high / mod / low) |
| --- | --- | --- |
| Before, v0.21.2 | 2 / 24 / 44 / 9 | 2 / 57 / 51 / 7 |
| After, `dev` 8e8441f | 0 / 0 / 3 / 0 | 0 / 2 / 7 / 0 |

- **Cleared in the runtime:** `cross-spawn`, `proxy-addr`, `@modelcontextprotocol/sdk` (1.29.0 → 1.32.3), `body-parser`, `fast-uri`, `hono`, `ip-address`, `ws` and `zod`.
- **Left:** 3 moderate `minimatch` advisories in the runtime, and 2 high `domutils` advisories outside it (web UI and docs tooling).
- The whole-workspace `bun audit` count went from 4 critical / 79 high to 0 / 2.
- License check: no denied license, in the runtime or elsewhere.

## Local checks (Windows, Bun 1.5.0, frozen lockfile)

| Check | Result |
| --- | --- |
| `bun install --frozen-lockfile` | exit 0 |
| `bun run type-check` | exit 0 |
| `check:package-edges` and the 4 drift checks (sdk-type-drift, test-cleanup-drift, mock-modules, git-exec) | all pass |
| Biome check on the changed files, and format on the whole tree | clean |
| factory-contracts / store / adapters / cli / control / inference | 78 / 91 / 395 (1 skip) / 40 (2 skip) / 349 (3 skip) / 159 (4 skip) pass, 0 fail |
| P07 gate (part of factory-control) | 3 pass |
| verify-upstreams (script + tests) | all verified; 7 passed |
| release-check.ts | all PASS (version, files, notices, links, quickstart, matrix 42 rows) |
| release-check / upstream-update / supply-chain / factory-pack / owf-factory tests | 15 / 23 / 13 / 5 / 23 passed |
| smoke-durable-workflow | 15 passed |
| recovery suite | 13 classes, 0 failed |
| M02 gate | 42 passed |
| owf-install (`OWF_TEST_INSTALL=1`) | 11 passed |
| owf-profile (after `build:web`) | 26 passed |

Skip counts are lower than at P12-GATE (cli 4 → 2, control 4 → 3). The difference is environmental: those tests skip when a tool or service is missing on the machine. No test was removed.

Before the fix, the trial clone showed two extra failures: P07-GATE and the fixture edits. Both came from the clone's `core.autocrlf=true`, which checked fixtures out with CRLF. This repository uses `false`, and with LF fixtures both pass. They are not regressions.

## CI

**First run: 53205499956, on `c22b961`, branch `owf/archon-dev-8e8441f`.**

- OpenWorkFactory checks: success.
- Upstream Archon baseline: failure, with two new failing steps.
  - `test:pack`: Archon dev dropped the `pack` test shard (its shards are now `cli|core|packages|scripts`). `scripts/archon-baseline.sh` now reads the shard list from upstream's own usage line, instead of naming the shards.
  - `validate:postgres-tests`: a new upstream check that needs a scratch PostgreSQL server (`ARCHON_TEST_PG_URL`). The upstream job now runs a Postgres service, the image Compose uses, pinned by digest, and passes its URL. The check is not skipped.
- Two known failures now pass and were removed from `archon-baseline-known.txt`: `test:core` and `validate:generated-files`.
- The job uploads the step logs (`archon-baseline-logs`). They were read test by test, because a known step can hide a new failing test.
  - `test:scripts` hid one real defect: `package layering > the package table in .archon/architecture.md equals PACKAGE_LAYERING`. OWF's rows for `factory-adapters`, `factory-cli` and `factory-control` were missing imports that the code has (`forge`, `git`, `factory-inference`, `isolation`). The rows now match, and `check-package-edges.test.ts` passes, 73 pass.
  - The other failures in known steps belong to the classes already recorded in P00-05a, described below.

| Step | Failing tests, and why |
| --- | --- |
| `test:cli` | `versionCommand > names Archon's commit…` and, new, `the update command line > plans, refuses a diverged upstream…`: both need `vendor/archon` to be its own git repository, and here it is a subtree. |
| `test:@archon/git` | `readArchonCommit > without a source root…`: same subtree cause. |
| `test:@archon/workflows` | the two `dry-run code execution` tests and, new, `dry-run source integrity > Python shared imports…` and `pack shared modules… (#3251)`: `'uv' executable not found in PATH` on the runner. |
| `test:scripts` | Caddy/Compose and `psql` tests: those tools are not on the runner. |
| `validate:ratchet` | `Cannot find the merge base with origin/dev`: this repository has no Archon `origin/dev`. |

The local `bun run test --plan scripts` passes, 997 pass and 0 fail, because the Linux-only cases skip on Windows.

**Second run: 53208809593, on `f18da0b`, after the fixes.** OpenWorkFactory checks: success. Upstream Archon baseline: success.

- `validate:postgres-tests` ran against the Postgres service: 246 s, exit 0.
- The remaining failures are the 5 known steps listed above. `test:scripts` now fails only on the two tests that need Caddy/Compose and `psql`.
- No failure outside the known list.

## Remaining

- Move the pin to the next Archon release when it is out, with `scripts/upstream-update.sh`.
- `.github/workflows/import-upstreams.yml` is the one-time P00 bootstrap. It still names v0.21.2 and is not run by this change.
