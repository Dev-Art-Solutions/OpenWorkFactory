#!/usr/bin/env bash
# Tests for scripts/install.sh and scripts/owf-demo.sh.
# Option and tool checks always run and install nothing. The full install
# (frozen bun install, then doctor in a temp OWF_HOME) runs only with
# OWF_TEST_INSTALL=1; otherwise it is reported as SKIP, never as PASS.
set -uo pipefail

repo_root="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
unset DATABASE_URL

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

install="$repo_root/scripts/install.sh"
# The Bun pin as a regex, read the way install.sh reads it.
pinned_re="$(sed -n 's/^ *"bun": *"\([^"]*\)".*/\1/p' "$repo_root/vendor/archon/package.json" | head -n1 | sed 's/\./\\./g')"
expect "unknown option" 2 "unknown option --bogus" -- bash "$install" --bogus
BUN="$tmp/no-bun" expect "bun missing" 3 "FAIL bun not found; install Bun $pinned_re" -- bash "$install"
mkdir -p "$tmp/bin"
printf '#!/usr/bin/env bash\necho 1.0.0\n' > "$tmp/bin/bun"
chmod +x "$tmp/bin/bun"
BUN="$tmp/bin/bun" expect "wrong bun refused before anything installs" 1 "FAIL bun 1\.0\.0 does not match the pinned $pinned_re" -- bash "$install"

expect "demo: usage" 2 "usage: scripts/owf-demo.sh" -- bash "$repo_root/scripts/owf-demo.sh" --bogus
before="$(ls -d "${TMPDIR:-/tmp}"/owf-demo.* 2>/dev/null | wc -l)"
expect "demo: credential-free flow, stale approval refused" 0 \
  "delivery refused: the approved digest is no longer the artifact" -- \
  env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u GITHUB_TOKEN bash "$repo_root/scripts/owf-demo.sh"
out="$(bash "$repo_root/scripts/owf-demo.sh" 2>&1)"
for want in "deliver: disabled; no approval yet" "deliver: disabled; the approval is stale" \
  "Blocker \(dependency\): depends on DEMO-1, which is CLAIMED" "doctor: required checks pass"; do
  if grep -q -E -- "$want" <<< "$out"; then echo "PASS demo shows: $want"; pass=$((pass + 1))
  else echo "FAIL demo lacks: $want"; failed=$((failed + 1)); fi
done
after="$(ls -d "${TMPDIR:-/tmp}"/owf-demo.* 2>/dev/null | wc -l)"
if [ "$before" = "$after" ]; then echo "PASS demo removes its home"; pass=$((pass + 1))
else echo "FAIL demo left $((after - before)) home(s) behind"; failed=$((failed + 1)); fi

if [ "${OWF_TEST_INSTALL:-}" = 1 ]; then
  OWF_HOME="$tmp/home" expect "full pinned install + doctor" 0 "doctor: required checks pass" -- bash "$install"
else
  echo "SKIP full pinned install + doctor (set OWF_TEST_INSTALL=1)"
fi

echo "owf-install: $pass passed, $failed failed"
[ "$failed" -eq 0 ]
