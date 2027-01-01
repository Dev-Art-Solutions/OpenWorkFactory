# Contributing to OpenWorkFactory

Thank you for helping. This page covers setting up, making a change, and what a change needs before it can be merged.

## Set up

Follow the [Quickstart](docs/setup/quickstart.md): Git, Bun 1.4.5 and bash (Git Bash on Windows), then `bash scripts/install.sh`. No account or API key is needed to build and test.

On Windows, clone with LF line endings, because several tools compare file bytes:

```bash
git clone -c core.autocrlf=false -c core.eol=lf https://github.com/Dev-Art-Solutions/OpenWorkFactory.git
```

Also on Windows: a space in the checkout path breaks some upstream Archon tests. Clone to a path without spaces if you run the full suites.

## Where code goes

- **`vendor/archon/packages/factory-*`** holds the factory itself: contracts, store, adapters, control, inference and the CLI. Most changes belong here.
- **`vendor/archon`** outside those packages is the pinned upstream Archon. Change it only where the factory needs a seam, keep the change small, and say why in the pull request. Updating the upstream version is a separate, reviewed procedure: [Upstream updates](docs/operations/upstream-updates.md).
- **`scripts/`** holds the operator scripts, with their tests in `scripts/tests/`.
- **`docs/`** holds the guides. [Capability matrix](docs/capability-matrix.md) says what is verified; keep it true when you change what a capability does.

## Rules for every change

- **Tests first where practical.** A change in behaviour comes with a test that fails without it.
- **No fake success.** An adapter for an external system is tested against a contract fixture, and says plainly that live verification is pending until someone runs it live.
- **Schema steps are additive.** Add tables, columns or indexes. Never rename, retype or drop what has shipped ([Upgrading](docs/operations/upgrade.md)).
- **Keep the boundaries.** Scope, tenant isolation, secrets, approvals and required gates stay intact ([Security policy](SECURITY.md)).
- **No new dependency** without a reason in the pull request. The license check refuses strong copyleft and source-available licenses in the factory runtime.
- **Pin by full SHA.** Workflow actions and upstream sources are pinned to full commit SHAs.

## Checks

Run what CI runs for the parts you touched. From `vendor/archon`:

```bash
bunx biome check --write <changed files>
bun run type-check
bun run check:package-edges
for s in sdk-type-drift test-cleanup-drift mock-modules git-exec; do bun scripts/check-$s.ts; done
(cd packages/<package> && bun test)
```

From the repository root:

```bash
bash scripts/tests/<the script test you touched>.test.sh
bun scripts/release-check.ts        # notices, links, quickstart commands, capability matrix
```

The full list is in `.github/workflows/ci.yml`.

## Pull requests

- One topic per pull request, with a title that says what changes.
- Describe what changed, how you tested it (commands and results), and what is still not covered.
- Update the docs and the [changelog](CHANGELOG.md) (under "Unreleased") when users or operators will notice the change.
- CI must pass. A maintainer reviews and merges; nobody merges their own pull request.

## Working with coding agents

Agents follow [AGENTS.md](AGENTS.md): one task card at a time from `docs/implementation/NEXT.md`, evidence for every card, and no release, merge or deployment without the owner.

## License

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE) of this repository. Code under `vendor/` keeps its upstream license ([Third-party notices](THIRD_PARTY_NOTICES.md)).
