#!/usr/bin/env bash
# Build an isolated Python environment for the pinned Harness2 sidecar and
# smoke-import the seams OWF integrates with.
#
#   * the vendor/harness2 tree at HEAD must equal the treeSha in
#     upstreams.lock.json (pristine pin; nothing is patched),
#   * the tracked tree is exported with git archive into HOME/src,
#   * uv installs CPython (pinned, default 3.12.14) into HOME/py with no
#     PATH shim and no registry entry; the venv lives in HOME/venv,
#   * harness2 is installed with NO extras (its core has no dependencies),
#   * the editor/probe/composer/reflector/executor/lessons modules import.
#
# --demo-docker also runs the upstream deterministic demo (no credentials,
# no model calls) in a pinned python:3.12 Linux container with
# --network none; upstream needs Linux (fcntl), so it cannot run on a
# Windows host. The image is removed afterwards if this run pulled it.
#
# HOME must not contain spaces. Default: a new temp directory.
#
# Usage: scripts/harness2-env.sh [--home DIR] [--uv PATH] [--python VER]
#                                [--manifest FILE] [--demo-docker]
set -euo pipefail

DEMO_IMAGE="python:3.12-slim@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76"
SEAMS="harness2.substrate.base harness2.core.proposer harness2.core.recursion harness2.core.selection harness2.core.library harness2.core.ledger harness2.core.tree harness2.core.spec harness2.core.context harness2.demo"

usage() { sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; }

repo_root="$(git rev-parse --show-toplevel)"
manifest="$repo_root/upstreams.lock.json"
home="${OWF_HARNESS2_HOME:-}"
uv="${UV:-uv}"
pyver="${OWF_HARNESS2_PYTHON:-3.12.14}"
demo=0

while [ $# -gt 0 ]; do
  case "$1" in
    --home) home="$2"; shift 2 ;;
    --uv) uv="$2"; shift 2 ;;
    --python) pyver="$2"; shift 2 ;;
    --manifest) manifest="$2"; shift 2 ;;
    --demo-docker) demo=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

case "$pyver" in
  3.12|3.12.*) ;;
  *) echo "harness2 sidecar is pinned to Python 3.12 (got $pyver)" >&2; exit 2 ;;
esac

[ -n "$home" ] || home="$(mktemp -d)"
case "$home" in
  *" "*) echo "home must not contain spaces: $home" >&2; exit 2 ;;
esac

json_field() { # <field> -- reads the harness2 entry of the manifest
  local py
  py="$(command -v python3 || command -v python || true)"
  if command -v jq >/dev/null 2>&1; then
    jq -r ".upstreams[] | select(.id==\"harness2\") | .$1" "$manifest"
  elif command -v node >/dev/null 2>&1; then
    node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const u=m.upstreams.find(x=>x.id==="harness2");console.log(u?u[process.argv[2]]:"")' "$manifest" "$1"
  elif [ -n "$py" ]; then
    "$py" -I -c 'import json,sys;m=json.load(open(sys.argv[1]));u=[x for x in m["upstreams"] if x["id"]=="harness2"];print(u[0][sys.argv[2]] if u else "")' "$manifest" "$1"
  else
    echo "need jq, node or python to read $manifest" >&2; exit 2
  fi
}

want_tree="$(json_field treeSha | tr -d '\r')"
local_path="$(json_field localPath | tr -d '\r')"
have_tree="$(git -C "$repo_root" rev-parse "HEAD:$local_path" 2>/dev/null || true)"
if [ -z "$want_tree" ] || [ "$have_tree" != "$want_tree" ]; then
  echo "harness2 pin mismatch: HEAD:$local_path=$have_tree lock=$want_tree" >&2
  exit 1
fi
echo "pin ok: $local_path tree $have_tree"

if ! command -v "$uv" >/dev/null 2>&1 && [ ! -x "$uv" ]; then
  echo "uv not found (pass --uv PATH or set UV)" >&2; exit 3
fi

mkdir -p "$home"
rm -rf "$home/src"; mkdir -p "$home/src"
git -C "$repo_root" archive HEAD "$local_path" | tar -x -C "$home/src" --strip-components=2

export UV_PYTHON_INSTALL_DIR="$home/py" UV_CACHE_DIR="$home/cache" UV_NO_CONFIG=1
"$uv" python install --no-bin --no-registry "$pyver" >/dev/null
"$uv" venv --quiet --python "$pyver" --python-preference only-managed "$home/venv"
venv_py="$home/venv/bin/python"
[ -x "$venv_py" ] || venv_py="$home/venv/Scripts/python.exe"
"$uv" pip install --quiet --python "$venv_py" "$home/src"

"$venv_py" -I -c '
import importlib, sys
import harness2
for name in sys.argv[1].split():
    importlib.import_module(name)
from importlib.metadata import version
print("smoke ok: python", sys.version.split()[0], "harness2", version("harness2"),
      "extras none,", len(sys.argv[1].split()), "seam modules")
' "$SEAMS"

if [ "$demo" -eq 1 ]; then
  command -v docker >/dev/null 2>&1 || { echo "docker not found" >&2; exit 3; }
  pulled=0
  docker image inspect "$DEMO_IMAGE" >/dev/null 2>&1 || { docker pull -q "$DEMO_IMAGE" >/dev/null; pulled=1; }
  name="owf-harness2-demo-$$"
  src_mount="$home/src"
  command -v cygpath >/dev/null 2>&1 && src_mount="$(cygpath -m "$home/src")"
  set +e
  MSYS_NO_PATHCONV=1 docker run --rm --name "$name" --network none --read-only \
    --tmpfs /work -v "$src_mount:/src:ro" -e PYTHONPATH=/src -w /work "$DEMO_IMAGE" \
    python -I -c 'import sys; sys.path.insert(0, "/src"); sys.argv=["harness2-demo","--output","/work/runs/demo","--k","2"]; from harness2.cli.demo import main; sys.exit(main())'
  code=$?
  set -e
  [ "$pulled" -eq 1 ] && docker rmi "$DEMO_IMAGE" >/dev/null 2>&1 || true
  [ "$code" -eq 0 ] || { echo "demo failed (exit $code)" >&2; exit "$code"; }
  echo "demo ok: network none, image $DEMO_IMAGE"
fi
echo "home: $home"
