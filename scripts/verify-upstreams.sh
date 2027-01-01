#!/usr/bin/env bash
# Verify the pinned upstream source snapshots recorded in upstreams.lock.json.
#
# For every upstream entry the script checks, at its baseline revision (the
# entry's baselineCommit when it has one, set by scripts/upstream-update.sh;
# otherwise the original import commit; --baseline overrides both):
#   * the localPath exists as a tree,
#   * its git tree SHA equals the recorded treeSha (pristine import),
#   * a license file exists inside it and matches the declared license.
# It then checks the current checkout separately:
#   * the localPath still has tracked files and a license file,
#   * whether the tracked tree differs from the baseline (reported, not failed,
#     unless --strict-current is given).
#
# Nothing is fetched or re-imported. Requires git and one JSON parser:
# jq, python3/python, or node (first one found is used).
#
# Usage: scripts/verify-upstreams.sh [--manifest FILE] [--baseline REV]
#                                    [--current REV] [--strict-current]
set -euo pipefail

DEFAULT_BASELINE="d822c70c4d7c3ffd3872b53e318a09e61e61bb8b"

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
}

repo_root="$(git rev-parse --show-toplevel)"
manifest="$repo_root/upstreams.lock.json"
baseline=""
current="HEAD"
strict_current=0

while [ $# -gt 0 ]; do
  case "$1" in
    --manifest) manifest="$2"; shift 2 ;;
    --baseline) baseline="$2"; shift 2 ;;
    --current) current="$2"; shift 2 ;;
    --strict-current) strict_current=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ ! -f "$manifest" ]; then
  echo "FAIL manifest not found: $manifest" >&2
  exit 1
fi

# Emit one tab-separated line per upstream: id, localPath, treeSha, license, baselineCommit.
# A missing baselineCommit prints as "-" so `read` keeps the fields in place.
parse_manifest() {
  local file="$1"
  if command -v jq >/dev/null 2>&1; then
    jq -r '.upstreams[] | [.id, .localPath, .treeSha, .license, (.baselineCommit // "-")] | @tsv' "$file"
    return
  fi
  local py
  for py in python3 python; do
    if command -v "$py" >/dev/null 2>&1 && "$py" -c 'import json' >/dev/null 2>&1; then
      "$py" -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
for u in data["upstreams"]:
    print("\t".join([str(u.get(k, "")) for k in ("id", "localPath", "treeSha", "license")] + [u.get("baselineCommit") or "-"]))
' "$file"
      return
    fi
  done
  if command -v node >/dev/null 2>&1; then
    node -e '
const data = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
for (const u of data.upstreams) {
  console.log([...["id", "localPath", "treeSha", "license"].map(k => u[k] ?? ""), u.baselineCommit || "-"].join("\t"));
}
' "$file"
    return
  fi
  echo "FAIL no JSON parser available (need jq, python3/python or node)" >&2
  return 1
}

# Text a license file must contain for each declared SPDX id.
license_marker() {
  case "$1" in
    MIT) echo "MIT License" ;;
    Apache-2.0) echo "Apache License" ;;
    *) echo "" ;;
  esac
}

# Print the path of the first license file directly under <rev>:<path>.
find_license() {
  local rev="$1" path="$2"
  git -C "$repo_root" ls-tree --name-only "$rev:$path" 2>/dev/null \
    | grep -E -i -m1 '^(LICENSE|LICENCE|COPYING)(\.[A-Za-z]+)?$' || true
}

# Resolve a baseline revision to a commit, or print nothing.
resolve_commit() {
  git -C "$repo_root" rev-parse --verify --quiet "$1^{commit}" 2>/dev/null || true
}
default_baseline="${baseline:-$DEFAULT_BASELINE}"
if [ -z "$(resolve_commit "$default_baseline")" ]; then
  echo "FAIL baseline revision not found: $default_baseline (shallow clone? run git fetch --unshallow)" >&2
  exit 1
fi
if ! current_commit="$(git -C "$repo_root" rev-parse --verify --quiet "$current^{commit}")"; then
  echo "FAIL current revision not found: $current" >&2
  exit 1
fi

entries="$(parse_manifest "$manifest")" || exit 1
if [ -z "$entries" ]; then
  echo "FAIL manifest lists no upstreams: $manifest" >&2
  exit 1
fi

echo "manifest: $manifest"
echo "baseline: $(resolve_commit "$default_baseline")"
echo "current:  $current_commit"

failures=0
fail() { echo "FAIL [$1] $2"; failures=$((failures + 1)); }

while IFS=$'\t' read -r id path tree_sha license entry_baseline; do
  id="${id%$'\r'}"; path="${path%$'\r'}"; tree_sha="${tree_sha%$'\r'}"; license="${license%$'\r'}"
  entry_baseline="${entry_baseline%$'\r'}"
  if [ -z "$baseline" ] && [ -n "$entry_baseline" ] && [ "$entry_baseline" != "-" ]; then
    baseline_commit="$(resolve_commit "$entry_baseline")"
    if [ -z "$baseline_commit" ]; then
      fail "$id" "baselineCommit $entry_baseline not found (shallow clone? run git fetch --unshallow)"
      continue
    fi
    echo "note [$id] baseline from the manifest: $baseline_commit"
  else
    baseline_commit="$(resolve_commit "$default_baseline")"
  fi
  if [ -z "$id" ] || [ -z "$path" ] || [ -z "$tree_sha" ] || [ -z "$license" ]; then
    fail "${id:-?}" "manifest entry is missing id, localPath, treeSha or license"
    continue
  fi

  # --- pristine baseline -------------------------------------------------
  if [ "$(git -C "$repo_root" cat-file -t "$baseline_commit:$path" 2>/dev/null)" != "tree" ]; then
    fail "$id" "path $path is not a tree at baseline"
    continue
  fi
  actual_tree="$(git -C "$repo_root" rev-parse "$baseline_commit:$path")"
  if [ "$actual_tree" != "$tree_sha" ]; then
    fail "$id" "tree SHA mismatch at baseline: expected $tree_sha, got $actual_tree"
  else
    echo "ok   [$id] baseline tree $actual_tree"
  fi

  marker="$(license_marker "$license")"
  lic_file="$(find_license "$baseline_commit" "$path")"
  if [ -z "$lic_file" ]; then
    fail "$id" "no license file under $path at baseline"
  elif [ -z "$marker" ]; then
    fail "$id" "unsupported license id in manifest: $license"
  elif ! git -C "$repo_root" show "$baseline_commit:$path/$lic_file" | grep -q -F "$marker"; then
    fail "$id" "$path/$lic_file does not look like $license"
  else
    echo "ok   [$id] baseline license $path/$lic_file ($license)"
  fi

  # --- current checkout --------------------------------------------------
  # No `| head` here: under pipefail git would die of SIGPIPE (exit 141) on Linux.
  tracked="$(git -C "$repo_root" ls-tree --name-only "$current_commit:$path" 2>/dev/null || true)"
  if [ -z "$tracked" ]; then
    fail "$id" "no tracked files under $path at $current"
    continue
  fi
  if [ -z "$(find_license "$current_commit" "$path")" ]; then
    fail "$id" "license file removed from $path at $current"
  fi
  current_tree="$(git -C "$repo_root" rev-parse "$current_commit:$path")"
  if [ "$current_tree" = "$tree_sha" ]; then
    echo "ok   [$id] current tree is pristine"
  else
    changed="$(git -C "$repo_root" diff --name-only "$baseline_commit" "$current_commit" -- "$path" | wc -l | tr -d ' ')"
    if [ "$strict_current" -eq 1 ]; then
      fail "$id" "current tree $current_tree differs from baseline ($changed tracked files modified)"
    else
      echo "note [$id] current tree $current_tree has $changed tracked modification(s) since baseline"
    fi
  fi
done <<< "$entries"

if [ "$failures" -gt 0 ]; then
  echo "verify-upstreams: $failures failure(s)"
  exit 1
fi
echo "verify-upstreams: all upstreams verified"
