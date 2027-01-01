#!/usr/bin/env bash
# Tests for scripts/supply-chain-report.ts (P12-03b) on a fixture lockfile and install tree,
# then the real tree's license policy and the workflow action pins. No network.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Bun on Windows reads /tmp against the current drive; hand it a native path.
if command -v cygpath >/dev/null 2>&1; then tmp_native="$(cygpath -m "$tmp")"; else tmp_native="$tmp"; fi
report="$repo_root/scripts/supply-chain-report.ts"

pass=0
failed=0

# expect <name> <expected-exit> <output-pattern> -- <command...>
expect() {
  local name="$1" want="$2" pattern="$3"; shift 4
  local out code
  out="$("$@" 2>&1)"; code=$?
  if [ "$code" = "$want" ] && grep -q -E -- "$pattern" <<< "$out"; then
    echo "PASS $name (exit $code)"; pass=$((pass + 1))
  else
    echo "FAIL $name (exit $code, wanted $want, pattern '$pattern')"
    sed 's/^/    | /' <<< "$out" | tail -40; failed=$((failed + 1))
  fi
}

# pkg <root> <name> <version> <license-json-or-empty>
pkg() {
  local dir="$1/node_modules/.bun/${2/\//+}@$3/node_modules/$2"
  mkdir -p "$dir"
  if [ -n "$4" ]; then
    printf '{"name":"%s","version":"%s","license":%s}\n' "$2" "$3" "$4" > "$dir/package.json"
  else
    printf '{"name":"%s","version":"%s"}\n' "$2" "$3" > "$dir/package.json"
  fi
}

# Fixture: factory-x -> a -> b (and a's own copy of c@2); web -> c@1, gpl-tool.
fx="$tmp/fx"
mkdir -p "$fx"
cat > "$fx/bun.lock" <<'EOF'
{
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root" },
    "packages/factory-x": { "name": "@archon/factory-x", "dependencies": { "a": "^1.0.0" } },
    "packages/web": { "name": "@archon/web", "dependencies": { "c": "^1.0.0", "gpl-tool": "1" } },
  },
  "packages": {
    "@archon/factory-x": ["@archon/factory-x@workspace:packages/factory-x"],
    "@archon/web": ["@archon/web@workspace:packages/web"],
    "a": ["a@1.0.0", "", { "dependencies": { "b": "^1", "c": "^2" } }, "sha512-AAAA"],
    "b": ["b@1.2.0", "", {}, "sha512-BBBB"],
    "c": ["c@1.0.0", "", {}, "sha512-CCCC"],
    "a/c": ["c@2.0.0", "", {}, "sha512-DDDD"],
    "gpl-tool": ["gpl-tool@1.0.0", "", {}, "sha512-EEEE"],
  }
}
EOF
pkg "$fx" a 1.0.0 '"MIT"'
pkg "$fx" b 1.2.0 '"(MIT OR GPL-3.0)"'
pkg "$fx" c 1.0.0 '"ISC"'
pkg "$fx" c 2.0.0 '"Apache-2.0"'
pkg "$fx" gpl-tool 1.0.0 '"GPL-3.0-only"'
cat > "$fx/audit.json" <<'EOF'
{
  "c": [
    { "severity": "high", "title": "c before 1.5 is bad", "vulnerable_versions": "<1.5.0", "url": "https://example.test/c1" },
    { "severity": "critical", "title": "c 2.x is worse", "vulnerable_versions": ">=2.0.0 <2.0.1", "url": "https://example.test/c2" }
  ],
  "b": [ { "severity": "high", "title": "b 0.x only", "vulnerable_versions": "<1.0.0", "url": "https://example.test/b" } ],
  "absent": [ { "severity": "critical", "title": "not installed", "vulnerable_versions": "*" } ]
}
EOF

fxn="$tmp_native/fx"
expect "fixture: runtime closure follows the nested override" 0 \
  "Components: 5 locked packages, 3 in the factory runtime" -- \
  bun "$report" --root "$fxn" --audit "$fxn/audit.json"
expect "fixture: MIT OR GPL is allowed, GPL outside the runtime is reported, not fatal" 0 \
  "Denied outside it: gpl-tool@1\.0\.0 \(GPL-3\.0-only\)" -- \
  bun "$report" --root "$fxn"
expect "fixture: advisories match installed versions, runtime first" 0 \
  "\| c \| 2\.0\.0 \| critical \| yes \|.*\| c \| 1\.0\.0 \| high \| no \|" -- \
  bash -c "bun '$report' --root '$fxn' --audit '$fxn/audit.json' | tr '\n' ' '"
expect "fixture: an advisory for a version not locked is not reported" 0 \
  "^Factory runtime: critical 1, high 0," -- \
  bun "$report" --root "$fxn" --audit "$fxn/audit.json"
out="$(bun "$report" --root "$fxn" --audit "$fxn/audit.json" 2>&1)"
if grep -q "b 0.x only\|not installed" <<< "$out"; then
  echo "FAIL fixture: unmatched advisories leaked into the report"; failed=$((failed + 1))
else
  echo "PASS fixture: unmatched advisories left out"; pass=$((pass + 1))
fi

expect "fixture: SBOM written" 0 "" -- bun "$report" --root "$fxn" --sbom "$fxn/sbom.json" --report "$fxn/r.md"
expect "fixture: SBOM is CycloneDX with hashes, licenses and runtime scope" 0 "^ok$" -- \
  bun -e "
    const b = JSON.parse(await Bun.file('$fxn/sbom.json').text());
    const c2 = b.components.find(c => c.name === 'c' && c.version === '2.0.0');
    const g = b.components.find(c => c.name === 'gpl-tool');
    const ok = b.bomFormat === 'CycloneDX' && b.components.length === 5 &&
      c2.scope === 'required' && c2.licenses[0].expression === 'Apache-2.0' &&
      c2.hashes[0].alg === 'SHA-512' && g.scope === 'optional' && c2.purl === 'pkg:npm/c@2.0.0';
    console.log(ok ? 'ok' : JSON.stringify(b, null, 1));"

# A denied license inside the factory runtime fails the check.
pkg "$fx" b 1.2.0 '"AGPL-3.0-only"'
expect "fixture: AGPL in the factory runtime fails" 1 \
  "denied license in the factory runtime: b" -- bun "$report" --root "$fxn"
# No license field is flagged for a person, not passed silently.
pkg "$fx" b 1.2.0 ''
expect "fixture: no license field goes to review" 0 \
  "To review by hand \(factory runtime, no SPDX license\): b@1\.2\.0 \(unknown\)" -- bun "$report" --root "$fxn"
rm -rf "$fx/node_modules/.bun/b@1.2.0"
expect "fixture: not installed is counted, not reviewed" 0 \
  "Not installed on this platform, license not read: 1 " -- bun "$report" --root "$fxn"
expect "usage: bad argument" 2 "bad argument" -- bun "$report" --root

# The real tree, when installed: no denied license in what the factory loads.
if [ -d "$repo_root/vendor/archon/node_modules/.bun" ]; then
  expect "real tree: license policy holds for the factory runtime" 0 \
    "Denied in the factory runtime: none\." -- \
    bun "$report" --root "$repo_root/vendor/archon"
else
  echo "SKIP real tree: vendor/archon is not installed"
fi

# Every workflow action is pinned to a full commit SHA, never a movable tag.
unpinned="$(grep -hE '^\s*(-\s+)?uses:' "$repo_root"/.github/workflows/*.yml | grep -vE 'uses:\s+[^@]+@[0-9a-f]{40}(\s|$)' || true)"
if [ -z "$unpinned" ]; then
  echo "PASS workflow actions pinned by SHA"; pass=$((pass + 1))
else
  echo "FAIL workflow actions not pinned by SHA:"; sed 's/^/    | /' <<< "$unpinned"; failed=$((failed + 1))
fi

echo "supply-chain: $pass passed, $failed failed"
[ "$failed" = 0 ]
