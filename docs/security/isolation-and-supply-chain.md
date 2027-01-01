# Isolation and supply chain

What OpenWorkFactory enforces around the code it runs, where its dependencies come from, and
the risks still open. Snapshot of 2027-01-01 (card P12-03b); regenerate the numbers with the
commands below rather than trusting this page when they matter.

## Boundaries that are enforced

| Boundary | How | Checked by |
| --- | --- | --- |
| Host credentials in build steps | A build step (gate G2, and QA through it) sees only `PATH`, `PATHEXT`, `SystemRoot`, `windir` and `LANG` of the runner, plus the approved policy's variables. It runs with a fresh, empty home and temp folder, removed after the build, so the runner's `~/.ssh`, `~/.git-credentials`, forge tokens and cloud configs are out of reach. | `build-runner.test.ts` (a step reading `~/.git-credentials` of a planted host home gets nothing), `security-boundaries.test.ts` |
| Egress | A role that needs no egress resolves to Archon's container backend with `--network none`; a role that needs non-root execution and no egress resolves to no backend and does not run (the container runner needs root, in-place controls no network). | `review-sandbox.test.ts`; live: `sandbox-egress.docker.test.ts` |
| Container probe (live) | In a container started with the resolved settings: no route to the internet or to a service on the host, no Docker socket, no host variable unless passed with `-e`, the worktree read-only, and the pids limit stops a process flood. The control run with open egress reaches the host, so "denied" is a real denial. | `OWF_TEST_DOCKER_IMAGE=<local alpine-based image> bun test src/sandbox-egress.docker.test.ts` in `factory-control` |
| Untrusted plugins | Archon checks a plugin against the checksums of its own release: that proves the download, not the author, and nothing is signed. `scripts/owf plugin add` and `plugin update` are refused unless `OWF_ALLOW_UNSIGNED_PLUGINS=1`; `owf doctor` fails on an installed plugin whose id is not listed in `OWF_APPROVED_PLUGINS`. | `owf-profile.test.sh`, `doctor.test.ts` |
| Licenses | No strong-copyleft, source-available or `UNLICENSED` package in the factory runtime (the dependency closure of the `factory-*` workspaces). A package without an SPDX license is listed for review. | `owf-supply-chain.test.sh`, in CI |
| Workflow actions | Every `uses:` in `.github/workflows` is pinned to a full commit SHA. | `owf-supply-chain.test.sh`, in CI |

## SBOM, licenses and vulnerabilities

```bash
# SBOM (CycloneDX 1.5) and license check; exit 1 on a denied license in the factory runtime
bun scripts/supply-chain-report.ts --root vendor/archon --sbom owf-sbom.cdx.json --report supply-chain.md

# With vulnerabilities: bun audit needs the network (npm advisory database)
(cd vendor/archon && bun audit --json > ../../audit.json)
bun scripts/supply-chain-report.ts --root vendor/archon --audit audit.json --report supply-chain.md
```

CI runs the license check on every push and keeps the SBOM and report as the `owf-sbom` artifact
(30 days). `bun audit` lists advisories by package name; the report matches each one against
the versions actually locked, so an advisory for a version not installed is not counted.

### Snapshot, 2027-01-01, after the upgrade to Archon `dev` 8e8441f

- 899 locked packages, 248 in the factory runtime.
- Licenses in the factory runtime: MIT 155, Apache-2.0 42, BSD-3-Clause 15, ISC 15,
  BlueOak-1.0.0 4, BSD-2-Clause 2, 0BSD 1; 12 platform binaries not installed on the
  machine that ran it. Denied: none, in the runtime or elsewhere.
- For review: `@anthropic-ai/claude-agent-sdk` 0.3.358 and its `win32-x64` binary declare
  "SEE LICENSE IN …" (proprietary terms), not an SPDX license.
- Advisories matching locked versions: factory runtime critical 0, high 0, moderate 3, low 0;
  elsewhere (web UI, docs site, providers, dev tools) critical 0, high 2, moderate 7, low 0.

Left after the upgrade:

| Package | Version | Severity | Factory runtime | Advisory |
| --- | --- | --- | --- | --- |
| minimatch | 11.0.13 | moderate | yes | [minimatch: Superlinear Compile-Time CPU DoS in mergeRows via Repeated #mergeKeys Recomputation](https://github.com/advisories/GHSA-p9q2-3w37-w9wr) |
| minimatch | 11.0.13 | moderate | yes | [minimatch: DFA cache eviction bypass causes excessive memory retention in minimatch with fixed patterns](https://github.com/advisories/GHSA-69rp-mmxg-f33g) |
| minimatch | 11.0.13 | moderate | yes | [minimatch cache weight ignores optimizationLevel:2 row expansion, retaining about 50 MB per 144-byte pattern and exhausting the Node.js heap](https://github.com/advisories/GHSA-x3pc-7mcg-p4r2) |
| domutils | 3.2.2 | high | no | [domutils: Many nodes from deeply nested or wide documents cause excessive CPU use in removeSubsets()](https://github.com/advisories/GHSA-42h4-gpjh-8xhf) |
| domutils | 3.2.2 | high | no | [domutils: Nested feed items multiply media objects in getFeed()](https://github.com/advisories/GHSA-67qx-9g9r-35qr) |

The snapshot before it (same day, Archon v0.21.2) had factory runtime critical 2, high 24,
moderate 44, low 9 and elsewhere critical 2, high 57, moderate 51, low 7, among them
`cross-spawn` 7.0.6 and `proxy-addr` 2.0.7 (critical) and `@modelcontextprotocol/sdk` 1.29.0
(high). The owner approved moving the pin to Archon `dev` to clear them (evidence/UPG-01.md).

## Unresolved risks

1. **Upstream pin is unreleased.** Archon is pinned to `dev` commit 8e8441f, not a release,
   by owner decision, to clear the advisories above. Move the pin to the next Archon release
   when one is out (docs/operations/upstream-updates.md). The two `domutils` advisories sit
   outside the factory runtime; whether they are reachable has not been assessed.
2. **No sandbox for risky roles.** Developer, QA, designer, documentation and reviewer roles
   need non-root execution without egress; no Archon backend offers both, so those runs are
   refused rather than run weaker. Until a non-root container runner exists, model-written
   code runs only through the trusted build runner (allowlisted variables, fresh home, argv
   without a shell), which controls no network.
3. **Plugin gate is in the wrapper.** `scripts/owf` refuses installs; calling Archon's CLI
   directly, or inside the Compose container, bypasses that gate. `owf doctor` still reports
   the installed plugin as not approved.
4. **Container base image by tag.** The Compose image builds from `oven/bun:1.5.0-slim` by tag
   (Archon's Dockerfile); Postgres is pinned by digest.
5. **Proprietary SDK license.** The Claude agent SDK's terms must be read before OWF is
   redistributed with it (release card P12-06).
6. **Vulnerability scan is not in CI.** It needs the network and its result changes daily;
   CI checks licenses, the SBOM and action pins offline. Run it before a release.
7. **Cold caches.** A fresh home per build means package managers start with an empty cache;
   a policy may point one at a shared cache folder through its approved variables.
