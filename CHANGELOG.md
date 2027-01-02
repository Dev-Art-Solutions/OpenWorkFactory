# Changelog

All notable changes to OpenWorkFactory are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [semantic versioning](https://semver.org). Upgrade steps are in [Upgrading](docs/operations/upgrade.md).

## [Unreleased]

### Changed

- **Archon pinned to `dev` 8e8441f** instead of the v0.21.2 release, by the owner's decision, to clear the upstream advisories: the factory runtime goes from 2 critical and 24 high to none (details in [Isolation and supply chain](docs/security/isolation-and-supply-chain.md)). The pin moves to the next Archon release once there is one.
- **Bun 1.5.0** is required, the version Archon `dev` pins. Install it before `bash scripts/install.sh`; `owf doctor` and the install script refuse another version.

### Added

- **Dev Art deployment adapter.** A deployment provider over DeploymentTool's MCP server: read-only preflight as the dry run, queued deployments followed to success, failure or the server's own rollback, and a journal that never resends a deployment whose answer was lost. Tested against DeploymentTool's contract; live verification pending.

### Security

- Cleared in the factory runtime: `cross-spawn` and `proxy-addr` (critical), `@modelcontextprotocol/sdk`, `body-parser`, `fast-uri`, `hono`, `ip-address`, `ws` and `zod` (high). Left: 3 moderate `minimatch` advisories in the runtime, and 2 high `domutils` advisories outside it.

## [0.1.0] - not released

The first version. It is prepared, and awaits the owner's decision to release it; no tag or package exists yet.

How far each part is verified, live or on fixtures, is in the [capability matrix](docs/capability-matrix.md).

### Added

- **Local factory with no account or key.** Install, a credential-free demo and `owf doctor`. Tasks with dependencies, questions and decisions, knowledge with approvals, and delivery bound to an approved artifact digest. Spec Kit feature import and export. SQLite by default, PostgreSQL 17 optional, Docker Compose for both.
- **Durable scheduling.** Intake, a fair ready queue, waits that survive restarts, cancel and retry, a decision inbox and per-project controls. Crash and recovery suite, and load and concurrency suite.
- **Inference.** Validated provider profiles with secret references. Ollama, InferHub coordinator and standalone node, generic OpenAI-compatible endpoints and an optional external plan. Request-level inference slots, separate tool pools, and a routing policy by privacy class and capability.
- **OpenCode executor.** OpenCode 2.7.0 as the developer and reviewer runtime, with per-run credentials, isolated configuration, and per-role permissions.
- **Engineering team.** Roles, context snapshots, PO refinement and epic decomposition. Worktrees, build and unit tests (G2), an independent reviewer (G3) with a repair loop, QA in real Chromium and on backends, design guidance and visual review, documentation, and a final evidence gate before publishing.
- **Delivery.** Forge permissions, events, pull requests, user feedback, a merge queue and recovery, against a sandbox forge. A deployment port with environment policy, staging, rollback and post-deploy verification.
- **Other work.** Research, content and data workflows, and custom packs with scoped MCP tools.
- **Harness² experiments.** Sidecar protocol, disposable candidates, budgets, reflection and a version registry, with a fake sidecar.
- **Operations.** `owf board` and the evidence view, security boundary tests, a sandbox egress policy, a plugin gate, a CycloneDX SBOM and a license check.
- **Supervised pilot.** `owf pilot forge` and `owf pilot work` run real tasks through OpenCode and the G2 and G3 gates on a local forge, and stop at the owner's approval.
- **Release packaging.** `owf version`, a backup before new schema steps, `scripts/release-check.ts`, `scripts/upstream-update.sh`, and the security, contribution, upgrade and upstream-update guides.

### Known limitations

- **Live verification is pending** for the Atelier adapter, live GitHub, the generic OpenAI-compatible provider, the external plan, InferHub retrieval rankers, external publishing channels and Harness² with a real model.
- **Blocked:** the Dev Art deployment adapter, until its connector contract exists.
- **No sandbox for risky roles** (non-root with no egress), and **no network isolation** for QA and Harness² runs.
- **The web console** has no OWF board yet; the board is CLI only.
