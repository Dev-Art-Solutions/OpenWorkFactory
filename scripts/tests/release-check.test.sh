#!/usr/bin/env bash
# Tests for scripts/release-check.ts: the real repository passes, and each check
# fails on a small synthetic repository with one defect planted. No network.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# Bun on Windows reads /tmp against the current drive; hand it a native path.
if command -v cygpath >/dev/null 2>&1; then tmp_native="$(cygpath -m "$tmp")"; else tmp_native="$tmp"; fi
check="$repo_root/scripts/release-check.ts"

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
    sed 's/^/    | /' <<< "$out" | tail -30; failed=$((failed + 1))
  fi
}

expect "the repository passes" 0 "PASS capability matrix" -- bun "$check"

# A minimal repository that passes every check.
make_fixture() {
  local r="$1"
  rm -rf "$r"
  mkdir -p "$r/vendor/up" "$r/vendor/archon/packages/factory-cli/src" \
    "$r/vendor/archon/packages/factory-inference/src" "$r/docs/setup" "$r/docs/operations" \
    "$r/docs/implementation/evidence" "$r/scripts" "$r/integrations/spec-kit"
  printf 'MIT License\n' > "$r/LICENSE"
  printf 'MIT License\n' > "$r/vendor/up/LICENSE"
  cat > "$r/upstreams.lock.json" <<'EOF'
{"schemaVersion":1,"upstreams":[{"id":"up","repositoryUrl":"https://example.invalid/up","commitSha":"1111111111111111111111111111111111111111","treeSha":"2222222222222222222222222222222222222222","license":"MIT","localPath":"vendor/up"}]}
EOF
  printf '{"version":"1.0.0"}\n' > "$r/integrations/spec-kit/spec-kit.lock.json"
  printf "export const OWF_VERSION = '1.2.3';\n" > "$r/vendor/archon/packages/factory-cli/src/version.ts"
  printf "export const OPENCODE_PIN = {\n  version: '9.9.9',\n};\n" > "$r/vendor/archon/packages/factory-inference/src/opencode.ts"
  printf '# Notices\n\n- up: MIT, vendor/up/LICENSE\n- Spec Kit: integrations/spec-kit/spec-kit.lock.json\n- OpenCode 9.9.9\n' > "$r/THIRD_PARTY_NOTICES.md"
  printf '# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - not released\n' > "$r/CHANGELOG.md"
  printf '# Security\n' > "$r/SECURITY.md"
  printf '# Contributing\n\nSee [the matrix](docs/capability-matrix.md).\n' > "$r/CONTRIBUTING.md"
  printf '#!/usr/bin/env bash\n' > "$r/scripts/owf"
  printf '# Fixture\n\n```bash\nbash scripts/owf doctor\n```\n\n[Quickstart](docs/setup/quickstart.md) and [web](https://example.invalid/x) and [anchor](#top).\n' > "$r/README.md"
  printf '# Quickstart\n\nRun `bash scripts/owf version`. Back to [README](../../README.md#fixture).\n' > "$r/docs/setup/quickstart.md"
  printf '# Upgrade\n' > "$r/docs/operations/upgrade.md"
  printf '# Upstream updates\n' > "$r/docs/operations/upstream-updates.md"
  printf '# P01-01a\n' > "$r/docs/implementation/evidence/P01-01a.md"
  cat > "$r/docs/capability-matrix.md" <<'EOF'
# Capability matrix

| Status | Meaning |
| --- | --- |
| `verified live` | prose table, not checked |

| Capability | Status | What was verified | Evidence |
| --- | --- | --- | --- |
| Store | verified locally | migrations | P01-01a |
EOF
}

fx="$tmp/fx"
run() { bun "$check" --root "$tmp_native/fx"; }

make_fixture "$fx"
expect "a complete fixture passes" 0 "PASS capability matrix \(1 rows\)" -- run

make_fixture "$fx"; printf "export const OWF_VERSION = '1.2';\n" > "$fx/vendor/archon/packages/factory-cli/src/version.ts"
expect "version must be semver" 1 "1.2 is not semver" -- run

make_fixture "$fx"; printf '# Changelog\n\n## [1.2.2]\n' > "$fx/CHANGELOG.md"
expect "changelog must have the version" 1 'no "## \[1.2.3\]" section' -- run

make_fixture "$fx"; : > "$fx/SECURITY.md"
expect "empty security policy fails" 1 "SECURITY.md is missing or empty" -- run

make_fixture "$fx"; rm "$fx/docs/operations/upstream-updates.md"
expect "missing upstream-update guide fails" 1 "upstream-updates.md is missing" -- run

make_fixture "$fx"; rm "$fx/vendor/up/LICENSE"
expect "upstream without license file fails" 1 "vendor/up: no LICENSE file" -- run

make_fixture "$fx"; printf '# Notices\n\n- up: vendor/up/LICENSE\n- integrations/spec-kit/spec-kit.lock.json\n- OpenCode 9.9.9\n' > "$fx/THIRD_PARTY_NOTICES.md"
expect "notices must name the license" 1 "does not name up's license MIT" -- run

make_fixture "$fx"; printf '# Notices\n\n- up: MIT, vendor/up/LICENSE\n- integrations/spec-kit/spec-kit.lock.json\n- OpenCode 1.0.0\n' > "$fx/THIRD_PARTY_NOTICES.md"
expect "notices must name the pinned OpenCode" 1 "pinned OpenCode 9.9.9" -- run

make_fixture "$fx"; printf '\n[gone](docs/nowhere.md)\n' >> "$fx/CONTRIBUTING.md"
expect "broken link fails" 1 "CONTRIBUTING.md: link to docs/nowhere.md" -- run

make_fixture "$fx"; printf '\n```md\n[in a code block](nowhere.md)\n```\n' >> "$fx/CONTRIBUTING.md"
expect "links in code blocks are ignored" 0 "PASS links" -- run

make_fixture "$fx"; printf 'Then `bash scripts/missing.sh`.\n' >> "$fx/docs/setup/quickstart.md"
expect "missing quickstart script fails" 1 "scripts/missing.sh does not exist" -- run

make_fixture "$fx"; sed -i 's/| verified locally |/| works great |/' "$fx/docs/capability-matrix.md"
expect "unknown matrix status fails" 1 'unknown status "works great"' -- run

make_fixture "$fx"; sed -i 's/| P01-01a |/| P99-01 |/' "$fx/docs/capability-matrix.md"
expect "matrix evidence must exist" 1 "evidence P99-01 does not exist" -- run

make_fixture "$fx"; sed -i 's/| P01-01a |/| see the tests |/' "$fx/docs/capability-matrix.md"
expect "matrix row must cite evidence" 1 "no evidence cited" -- run

echo "release-check tests: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
