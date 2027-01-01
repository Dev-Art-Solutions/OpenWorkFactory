#!/usr/bin/env bash
# Prepare an upstream update on a local integration branch, for review.
#
# Moves one vendored upstream (an entry of upstreams.lock.json) to a new commit in
# two commits on a new branch `integration/upstream-<id>-<short sha>`:
#   1. "pristine": vendor/<id> replaced by the new upstream tree, byte for byte.
#      This commit is the entry's new verifiable baseline.
#   2. "reapply": OpenWorkFactory's own changes to vendor/<id> (old baseline to
#      the starting commit) applied again with a 3-way merge, and the manifest
#      updated: commitSha, treeSha and baselineCommit (commit 1).
# When the reapply conflicts, the branch is left at commit 1 with the conflicts
# in the working tree, and the script exits 3: resolve them, then follow the
# printed steps. Nothing is pushed, merged or published.
#
# The branch must reach main with its commits intact (a fast-forward or a merge
# commit, never a squash): baselineCommit names commit 1.
#
# Usage: scripts/upstream-update.sh --id <upstream id> --commit <sha>
#                                   [--url <repository>] [--branch <name>]
#   --url     fetch from here instead of the manifest's repositoryUrl (a mirror,
#             or a local path in tests)
#   --branch  name of the integration branch (default as above)
set -euo pipefail

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
}

id=""
commit=""
url=""
branch=""
while [ $# -gt 0 ]; do
  case "$1" in
    --id) id="$2"; shift 2 ;;
    --commit) commit="$2"; shift 2 ;;
    --url) url="$2"; shift 2 ;;
    --branch) branch="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
if [ -z "$id" ] || [ -z "$commit" ]; then
  echo "--id and --commit are required" >&2
  usage >&2
  exit 2
fi
if ! [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "--commit must be a full 40-character commit SHA, got: $commit" >&2
  exit 2
fi

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"
manifest="upstreams.lock.json"

py=""
for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import json' >/dev/null 2>&1; then
    py="$candidate"; break
  fi
done
if [ -z "$py" ]; then
  echo "python3 (or python) is required to edit $manifest" >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "the working tree is not clean: commit or stash first" >&2
  exit 1
fi

# id, localPath, repositoryUrl, commitSha, baselineCommit (or -)
entry="$("$py" - "$manifest" "$id" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
for u in data["upstreams"]:
    if u["id"] == sys.argv[2]:
        print("\t".join([u["localPath"], u["repositoryUrl"], u["commitSha"], u.get("baselineCommit") or "-"]))
        break
PY
)"
if [ -z "$entry" ]; then
  echo "no upstream with id $id in $manifest" >&2
  exit 1
fi
IFS=$'\t' read -r path repo_url old_commit old_baseline <<< "$entry"
old_baseline="${old_baseline%$'\r'}"
if [ "$old_baseline" = "-" ]; then
  old_baseline="$(sed -n 's/^DEFAULT_BASELINE="\([0-9a-f]*\)"$/\1/p' scripts/verify-upstreams.sh)"
fi
if [ "$old_commit" = "$commit" ]; then
  echo "$id is already pinned at $commit" >&2
  exit 1
fi

start="$(git rev-parse HEAD)"
short="${commit:0:12}"
branch="${branch:-integration/upstream-$id-$short}"
if git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; then
  echo "branch $branch already exists" >&2
  exit 1
fi

echo "upstream:  $id ($path)"
echo "from:      $old_commit (baseline $old_baseline)"
echo "to:        $commit"
echo "start:     $start"

git fetch --no-tags --quiet "${url:-$repo_url}" "$commit"
if [ "$(git rev-parse FETCH_HEAD)" != "$commit" ]; then
  echo "fetched $(git rev-parse FETCH_HEAD), not $commit" >&2
  exit 1
fi
new_tree="$(git rev-parse "$commit^{tree}")"

owf_changes="$(git diff --name-only "$old_baseline" "$start" -- "$path" | wc -l | tr -d ' ')"
echo "ours:      $owf_changes file(s) changed in $path since the old baseline"
if git cat-file -e "$old_commit^{commit}" 2>/dev/null; then
  overlap="$(comm -12 \
    <(git diff --name-only "$old_baseline" "$start" -- "$path" | sed "s|^$path/||" | sort) \
    <(git diff --name-only "$old_commit" "$commit" | sort))"
  echo "theirs:    $(git diff --name-only "$old_commit" "$commit" | wc -l | tr -d ' ') file(s) changed upstream"
  if [ -n "$overlap" ]; then
    echo "both changed (review these first):"
    sed 's/^/  /' <<< "$overlap"
  fi
fi

git switch --quiet -c "$branch"

# 1. pristine import
git rm -r --quiet "$path"
rm -rf "$path"
git read-tree --prefix="$path/" -u "$new_tree"
git commit --quiet -m "$id: pristine upstream tree at $commit

Upstream update ($old_commit -> $commit) on an integration branch.
vendor tree $new_tree; this commit is the new baseline in $manifest."
pristine="$(git rev-parse HEAD)"
echo "pristine:  $pristine"

# 2. reapply OpenWorkFactory's changes
patch="$(mktemp)"
trap 'rm -f "$patch"' EXIT
git diff --binary "$old_baseline" "$start" -- "$path" > "$patch"

"$py" - "$manifest" "$id" "$commit" "$new_tree" "$pristine" <<'PY'
import json, sys
path, uid, commit, tree, baseline = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    data = json.load(f)
for u in data["upstreams"]:
    if u["id"] == uid:
        u["commitSha"] = commit
        u["treeSha"] = tree
        u["baselineCommit"] = baseline
with open(path, "w", encoding="utf-8", newline="") as f:
    f.write(json.dumps(data, indent=2) + "\n")
PY

if [ -s "$patch" ] && ! git apply --3way --index --whitespace=nowarn "$patch"; then
  git add "$manifest"
  echo
  echo "CONFLICT: OpenWorkFactory's changes do not apply cleanly on $commit."
  echo "Branch $branch is at the pristine commit; conflicts are in the working tree:"
  git diff --name-only --diff-filter=U | sed 's/^/  /'
  echo "Resolve them, then: git add -A && git commit -m \"$id: reapply OpenWorkFactory changes on $short\""
  echo "Then run the checks listed in docs/operations/upstream-updates.md."
  exit 3
fi
git add "$manifest"
git commit --quiet -m "$id: reapply OpenWorkFactory changes on $short

$owf_changes file(s) of $path carried over from $start.
$manifest: commitSha $commit, treeSha $new_tree, baselineCommit $pristine."
echo "reapplied: $(git rev-parse HEAD)"
echo
echo "Branch $branch is ready for review. Nothing was pushed."
echo "Next: the checks in docs/operations/upstream-updates.md, then the owner's review."
