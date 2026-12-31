# Spec Kit (pinned external CLI)

OpenWorkFactory uses [github/spec-kit](https://github.com/github/spec-kit) (MIT) as a pinned
external CLI, not as copied source. The pin lives in `spec-kit.lock.json`:
release `v1.5.1`, installed from its immutable commit `98cc449`.

Install (needs Python 3.11+ and [uv](https://docs.astral.sh/uv/)):

```bash
uv tool install specify-cli --from git+https://github.com/github/spec-kit.git@98cc4491171b7037b54a6fcfc83e829b958ad5e2
```

Check the installed CLI without changing anything:

```bash
scripts/check-spec-kit.sh          # exit 0 ok, 3 missing, 4 wrong version
```

`SPECIFY_BIN=/path/to/specify` checks a specific executable instead of the one on `PATH`.
