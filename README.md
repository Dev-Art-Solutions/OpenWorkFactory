# OpenWorkFactory

An open-source, local-first autonomous work factory for independently verified AI workflows across software engineering, research, writing, and other domains.

## Project status

Version 0.1.0 is prepared and not released: the release awaits the owner's decision. Milestones M00–M12 are done. The Dev Art deployment adapter is tested against DeploymentTool's contract, and its live check waits for a granted instance.

The factory runs locally with no account or key. Some adapters are verified live, and others only against contract fixtures. The [capability matrix](docs/capability-matrix.md) shows which is which, and [CHANGELOG.md](CHANGELOG.md) lists what 0.1.0 contains and its known limitations.

## Local quickstart

Requirements: Git, [Bun](https://bun.sh) 1.5.0 (the version pinned in `vendor/archon/package.json`), and bash (Git Bash on Windows). No API key or account is needed.

```bash
git clone https://github.com/Dev-Art-Solutions/OpenWorkFactory.git
cd OpenWorkFactory
bash scripts/install.sh                     # pinned sources, frozen-lockfile install, then owf doctor
bash scripts/owf-demo.sh                    # credential-free demo in a throwaway home
bash scripts/owf doctor                     # what this machine can actually do
(cd vendor/archon && bun run build:web)     # web UI used by `serve`
bash scripts/owf serve                      # Archon server on http://127.0.0.1:3190
```

With Docker instead: `docker compose up -d --build` (SQLite), or `docker compose --profile postgres up -d --build` (PostgreSQL). [Quickstart](docs/setup/quickstart.md) covers the install, the demo, every doctor check, Compose, Ollama, InferHub, Spec Kit and the options.

`bash scripts/owf version` prints the OpenWorkFactory version, the engine, the schema steps and the upstream pins.

`scripts/owf` runs the pinned Archon CLI with the OpenWorkFactory local profile: `OWF=1`, its own home `~/.owf` (never Archon's `~/.archon`), loopback `127.0.0.1`, port `3190` and telemetry off. Override with `OWF_HOME`, `OWF_HOST` and `OWF_PORT`. Every other argument goes to Archon unchanged, for example `bash scripts/owf workflow list`.

Checks used by CI (`.github/workflows/ci.yml`):

```bash
bash scripts/tests/verify-upstreams.test.sh
bash scripts/tests/check-spec-kit.test.sh
bash scripts/tests/factory-pack.test.sh           # loads the vendored factory pack
bash scripts/tests/smoke-durable-workflow.test.sh # fake provider, pause/resume, shell
bash scripts/tests/owf-profile.test.sh
bash scripts/tests/owf-factory.test.sh            # factory commands, no network
bash scripts/tests/owf-m02-gate.test.sh           # standalone local operation end to end
bash scripts/tests/owf-install.test.sh            # install script checks and the demo
bash scripts/tests/upstream-update.test.sh        # integration-branch upstream updates, on fixtures
bun scripts/release-check.ts                      # notices, links, quickstart commands, capability matrix
bash scripts/archon-baseline.sh --known docs/implementation/archon-baseline-known.txt
```

Local tasks, questions, knowledge, approval-bound delivery and Spec Kit files work with no network and no accounts: see [Standalone local operation](docs/setup/local-standalone.md).

The engineering-team gates (review, repair loop, QA, design, documentation) are described in [Engineering gates](docs/guide/engineering-gates.md).

Roles, workflows and scoped MCP tools are imported and exported as versioned packs, starting from templates: see [Custom packs](docs/guide/custom-packs.md).

How many agents, projects and model slots one install handles, and when to use PostgreSQL for several worker processes: [Capacity and concurrency](docs/guide/capacity-and-concurrency.md).

What is isolated, how plugins are gated, the SBOM and license check, and the open supply-chain risks: [Isolation and supply chain](docs/security/isolation-and-supply-chain.md).

How to run the supervised pilot on real work, with a person watching every step: [Supervised pilot](docs/operations/supervised-pilot.md).

Moving to a newer version, with the database backup that comes first: [Upgrading](docs/operations/upgrade.md). Moving a vendored upstream to a newer commit, on a reviewed integration branch: [Upstream updates](docs/operations/upstream-updates.md).

Reporting a vulnerability: [SECURITY.md](SECURITY.md). Making a change: [CONTRIBUTING.md](CONTRIBUTING.md).

Spec Kit is a pinned external CLI: see [integrations/spec-kit](integrations/spec-kit/README.md) and `bash scripts/check-spec-kit.sh`.

## Source layout

- `vendor/archon/` — general-purpose workflow engine
- `vendor/archon-software-factory/` — software workflow pack
- `vendor/harness2/` — recursive agent harnessing research framework
- `upstreams.lock.json` — exact source pins and verified tree hashes
- `IMPLEMENTATION_PLAN.md` — indexed implementation roadmap and individual task links
- `THIRD_PARTY_NOTICES.md` — attribution and license pointers
- `integrations/spec-kit/` — pinned Spec Kit CLI (external dependency, not copied source)
- `scripts/` — verification, bootstrap, smoke and profile scripts, with tests in `scripts/tests/`

## Attribution

OpenWorkFactory builds on [Archon](https://github.com/coleam00/Archon) by Cole Medin (MIT), the [Archon Software Factory](https://github.com/dynamous-community/archon-software-factory) by Rasmus Widing (MIT), [Harness²](https://github.com/google-research/harness2) by Google LLC (Apache-2.0) and [Spec Kit](https://github.com/github/spec-kit) by GitHub (MIT). Each imported tree keeps its own license; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Start implementing

OpenCode and other coding agents: read [AGENTS.md](AGENTS.md), then [NEXT.md](docs/implementation/NEXT.md) and its single task card. Complete cards sequentially on a phase branch, commit each card, and submit one PR per phase after its gate passes. Claude Code, OpenCode and other agents can hand off the same branch via NEXT.md; await review before the next phase. Do not scan the full vendor tree or read the complete architecture at startup.