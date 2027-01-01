# Upstream updates

OpenWorkFactory vendors three upstream projects as source trees, pinned in [upstreams.lock.json](../../upstreams.lock.json):

| Id | Path | Upstream |
| --- | --- | --- |
| `archon` | `vendor/archon` | [coleam00/Archon](https://github.com/coleam00/Archon) |
| `archon-software-factory` | `vendor/archon-software-factory` | [dynamous-community/archon-software-factory](https://github.com/dynamous-community/archon-software-factory) |
| `harness2` | `vendor/harness2` | [google-research/harness2](https://github.com/google-research/harness2) |

OpenWorkFactory changes `vendor/archon` in place: the `factory-*` packages, the CLI wiring and some fixes. Moving to a newer upstream means bringing those changes along. This guide defines how, on an **integration branch** that a person reviews before anything reaches `main`.

## Rules

- **Nothing moves on its own.** An upstream update is always a deliberate, reviewed change. No job pulls upstream automatically.
- **Full commit SHAs only.** A tag or branch name can move; the update pins a 40-character commit.
- **The pristine tree stays provable.** Every pin has a commit in this repository whose `vendor/<id>` is exactly the upstream tree. `scripts/verify-upstreams.sh` checks it on every CI run, with the license.
- **The owner decides.** Security advisories in the pinned upstream (see [Isolation and supply chain](../security/isolation-and-supply-chain.md)) are reasons to update, but the update itself is the owner's decision.
- **No squash merge.** The integration branch reaches `main` by a fast-forward or a merge commit, so that its first commit, the new baseline, keeps its SHA.

## The integration branch

`scripts/upstream-update.sh` prepares it locally. It pushes nothing.

```bash
bash scripts/upstream-update.sh --id archon --commit <40-character sha>
```

The script:

1. Refuses a dirty working tree, an unknown id, a short SHA, the current pin or an existing branch.
2. Fetches the commit from the manifest's `repositoryUrl` (or `--url`), and checks that the fetched commit is the one asked for.
3. Prints what changed on each side since the last pin, and the files **both** sides changed: review those first.
4. Creates `integration/upstream-<id>-<first 12 characters of the sha>` with two commits:
   - **pristine**: `vendor/<id>` replaced by the new upstream tree, byte for byte. This commit is the new baseline.
   - **reapply**: OpenWorkFactory's own changes (from the old baseline to the starting commit) applied with a 3-way merge. The manifest gets the new `commitSha`, `treeSha` and `baselineCommit` (the pristine commit).
5. On a conflict, it stops at the pristine commit with the conflicts in the working tree, and exits 3. Resolve them, `git add -A`, then commit with the message it prints.

The manifest's `baselineCommit` is what `verify-upstreams.sh` checks for that entry. An entry without one uses the original import commit.

## Checks on the integration branch

Run all of them before asking for review. Each must pass, and any failure is fixed on the branch.

```bash
bash scripts/verify-upstreams.sh                 # pristine baseline, license, current tree
bash scripts/install.sh                          # frozen lockfile (bun.lock may need a reviewed update)
cd vendor/archon
bun run type-check && bun run check:package-edges
for s in sdk-type-drift test-cleanup-drift mock-modules git-exec; do bun scripts/check-$s.ts; done
for pkg in factory-contracts factory-store factory-adapters factory-cli factory-control factory-inference; do
  (cd "packages/$pkg" && bun test) || exit 1
done
cd ../..
bash scripts/archon-baseline.sh --known docs/implementation/archon-baseline-known.txt
bun scripts/supply-chain-report.ts --root vendor/archon --report supply-chain.md
bun scripts/release-check.ts
```

Also:

- **Upstream database migrations.** Archon migrates its own tables when it opens the database. Read the upstream changelog for schema changes, and test an upgrade of a copy of a real OWF home ([Upgrading](upgrade.md)).
- **Known baseline failures.** If upstream fixed or added failures, update `docs/implementation/archon-baseline-known.txt` in the same branch, and say why in the review.
- **Push the branch** (`integration/...`); CI runs on pull requests. Pushing needs the owner's permission like any other live action.

## Review and merge

The review covers:

- The "both changed" files from step 3, and every conflict resolution.
- The supply-chain report: new packages, changed licenses, advisories fixed or added.
- The upstream changelog between the two pins.

The owner merges the branch without squashing. After the merge, `verify-upstreams.sh` on `main` reports the new baseline from the manifest.

## Limits

- **`.github/workflows/import-upstreams.yml`** is the one-time import of the original pins. It does not perform updates, and it is not changed by them.
- **Harness²** is Linux-only upstream. Check an update of it in WSL or a container ([Harness² sidecar](../setup/harness2-sidecar.md)).
- **Tested on fixtures.** `scripts/tests/upstream-update.test.sh` covers a clean update, a conflicting one and the refusals on throwaway repositories. No real upstream update has been made yet.
