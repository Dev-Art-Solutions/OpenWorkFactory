> Reference only. Follow AGENTS.md and the selected individual task for execution. Proposed code paths and APIs are not verified implementation.

## 2. Upstream selection and repository setup

### 2.1 Chosen base

Import the source of [coleam00/Archon](https://github.com/coleam00/Archon) (MIT). Its documented seams include durable DAG workflows, waits, approvals, queues, provider plugins, GitHub forge, isolation/worktrees, SQLite/PostgreSQL and console. Its general workflow nodes are a better match for multi-domain work than a code-only orchestrator.

Upstream inspected on 2026-12-30: default branch returned by GitHub API was `dev`, package.json 0.21.2, Bun engine 1.4.5. This is not a pin to a commit. Select a stable released commit compatible with the software factory pack, run baseline first, record the exact commit in the lock manifest. Verify the default/stable branch and release history before importing the source into the independent repository. Never assume `dev` is production-ready.

Reuse through separately pinned source imports and adapters:
- [dynamous-community/archon-software-factory](https://github.com/dynamous-community/archon-software-factory) (MIT): import its source under `vendor/archon-software-factory/` as a pinned workflow pack. Existing intake, epic splitting, review, checks, human land gate and bindings are valuable; do not blindly import security or landing policies.
- [google-research/harness2](https://github.com/google-research/harness2) (Apache-2.0): import its source under `vendor/harness2/` and run it from a pinned, isolated Python environment/sidecar. Adapt its refinement components, not its benchmark runner as production controller. Preserve upstream license and third-party notices.
- [github/spec-kit](https://github.com/github/spec-kit) (MIT): install a pinned CLI and use supported skills/workflows; avoid copying all source. Native Spec Kit integration should read/write feature artifacts in isolated workspaces.
- OpenCode: optional execution adapter using a pinned supported release and documented headless interface. Do not copy its whole source merely to invoke it.
- OpenAI Symphony, Paperclip, OpenHands and SuperPlane: reference designs only, not additional imported code unless an explicit gap and license review justify it.

### 2.2 Bootstrap — independent repository, not a GitHub fork

Target repo must be verified before mutation. The owner creates a new, independent repository named OpenWorkFactory (not a GitHub fork) and grants write access. If the target is missing or inaccessible, stop repository mutations and ask for the exact URL/access. Import the source of Archon, its software-factory pack, and Harness² into separate directories in this single repository. Preserve upstream license and copyright files, provenance and pinned commit references. No embedded .git directories, no competing package manifests at the same root. Do not copy upstream datasets, generated dependencies, caches, secrets or private configuration. Keep each imported upstream build independently reproducible.

After an initial commit exists in the independently created repo, use a local authenticated clone and reviewed immutable refs. The following is illustrative; resolve actual SHAs before use and do not execute with placeholders:

```bash
git clone https://github.com/Dev-Art-Solutions/OpenWorkFactory.git
cd OpenWorkFactory
git switch -c owf/bootstrap
git remote add archon-upstream https://github.com/coleam00/Archon.git
git remote add factory-pack-upstream https://github.com/dynamous-community/archon-software-factory.git
git remote add harness2-upstream https://github.com/google-research/harness2.git
git fetch archon-upstream --tags
git fetch factory-pack-upstream --tags
git fetch harness2-upstream --tags
# Resolve and validate ARCHON_SHA, PACK_SHA, HARNESS2_SHA before import.
git subtree add --prefix=vendor/archon "$ARCHON_SHA" --squash
git subtree add --prefix=vendor/archon-software-factory "$PACK_SHA" --squash
git subtree add --prefix=vendor/harness2 "$HARNESS2_SHA" --squash
```

If an upstream contains submodules, review and pin their dependencies explicitly rather than silently dropping them. Review upstream size and license obligations before import. Keep source copies in separate subtrees, not GitHub forks or floating submodules. Use a reviewed update procedure per subtree. Create `upstreams.lock.json` with entries `id, repositoryUrl, commitSha, version, license, integrationMode, localPath, verifiedAt, verificationCommand`. Resolve SHA using authenticated GitHub or git ls-remote; do not fill an invented SHA. Spec Kit and OpenCode are initially pinned external dependencies, not full source copies, unless later required by an adapter gap.

Proposed layout:
- `vendor/archon/` = existing upstream source with its own monorepo/build/lockfile/license. Run Bun commands from this directory; preserve internal package names initially.
- `vendor/archon-software-factory/` = original pinned pack with license, used as reference and installed/configured through the pack seam.
- `vendor/harness2/` = original pinned Python source and licenses, not benchmark datasets or installed dependencies.
- `packs/owf-engineering/` = adapted original OWF workflow pack, based on the imported pack.
- `packs/owf-research/`, `packs/owf-content/` = original packs.
- `integrations/harness2/` = own adapter and dependency lock.
- `integrations/spec-kit/` = pinned CLI interface and fixtures.
- `docs/implementation/` = plan, artifact schemas, source map, ADRs and progress.
- Root `README.md`, `LICENSE` (new original code), `THIRD_PARTY_NOTICES.md`, `upstreams.lock.json`, bootstrap scripts, CI and Compose orchestration. Upstream license files remain in every subtree.

Do not rebrand package names, binaries or data directories until a compatibility baseline exists. Provide new OWF executable alias/profile with separate state home; do not overwrite existing Archon user state.

