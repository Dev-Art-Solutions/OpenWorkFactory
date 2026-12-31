# P00-GATE — execution evidence

- Status: PASS
- Branch / tested commit SHA: `owf/p00` at `46dc0918`; CI run https://github.com/Dev-Art-Solutions/OpenWorkFactory/actions/runs/52901687690 (success: `owf` 51 s, `upstream` 17 m).
- Phase acceptance cases:
  - Clean clone installs frozen deps and runs documented tests: PASS. CI checks out a clean clone, `scripts/bootstrap-archon.sh` (frozen lockfile, lock unchanged), then the README's documented tests: verify-upstreams 7/7, check-spec-kit 5/5, factory-pack 3/3, smoke-durable-workflow 15/15, owf-profile 15/15 (serve case run, not skipped). Locally the same tree cloned to `D:/tmp/owf-baseline` installed frozen (841 packages).
  - Upstream copyright/license notices and pinned provenance preserved: PASS. `bash scripts/verify-upstreams.sh --strict-current` exit 0: all three trees equal their recorded tree SHAs at the baseline and at HEAD, licenses present and matching (MIT, MIT, Apache-2.0). `THIRD_PARTY_NOTICES.md` lists all three plus Spec Kit.
  - Upstream lock contains real immutable SHAs: PASS. `gh api repos/<repo>/commits/<sha>` returns the same SHA for Archon `4a6c25c…`, archon-software-factory `3c99c85…`, harness2 `6868817…`; Spec Kit pinned to commit `98cc449…` (`git ls-remote` of `v1.5.1`).
  - Baseline behavior unchanged: PASS. `git diff main..HEAD -- vendor` is empty; `--strict-current` passes.
  - No secret files tracked: PASS. Name scan of `git ls-files` for `.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*.json`, `secrets.*`, `*.p12`, `*.pfx`: none. Content scan of the 167 non-vendor files for GitHub/OpenAI/AWS token shapes and private-key headers: none.
  - Upstream test failures: 7 Archon steps fail on Linux (listed with test names in evidence/P00-05a.md, tracked in `docs/implementation/archon-baseline-known.txt`, reported by every CI run). Per the owner's instruction (2026-12-31) the written per-failure disposition is skipped; the known-failures list is the record.
- Cards: P00-01, P00-02, P00-03a, P00-03b, P00-03c, P00-04a, P00-04b, P00-05a, P00-05b all PASS with evidence in this directory.
- Limitations: see each card; notably the space in the local checkout path and CRLF checkouts break upstream Archon tests on Windows (P00-03b), not on Linux CI.
- Next ID (only if PASS): P01-01a
