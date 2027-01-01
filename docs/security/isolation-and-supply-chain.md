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

### Snapshot, 2027-01-01

- 1088 locked packages, 303 in the factory runtime.
- Licenses in the factory runtime: MIT 208, Apache-2.0 41, ISC 17, BSD-3-Clause 16,
  BlueOak-1.0.0 3, BSD-2-Clause 2, Unlicense 1, 0BSD 1; 12 platform binaries not installed
  on the machine that ran it. Denied: none, in the runtime or elsewhere.
- For review: `@anthropic-ai/claude-agent-sdk` 0.3.354 and its `win32-x64` binary declare
  "SEE LICENSE IN …" (proprietary terms), not an SPDX license.
- Advisories matching locked versions: factory runtime critical 2, high 24, moderate 44,
  low 9; elsewhere (web UI, docs site, providers, dev tools) critical 2, high 57, moderate 51,
  low 7.

Critical and high in the factory runtime:

| Package | Version | Severity | Factory runtime | Advisory |
| --- | --- | --- | --- | --- |
| cross-spawn | 7.0.6 | critical | yes | [cross-spawn: Command injection on Windows when spawning batch files](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) |
| proxy-addr | 2.0.7 | critical | yes | [proxy-addr vulnerable to IP spoofing via IPv4-mapped IPv6 trust subnet](https://github.com/advisories/GHSA-jqcg-44mw-7w3h) |
| @modelcontextprotocol/sdk | 1.29.0 | high | yes | [MCP TypeScript SDK: Experimental tasks were not tied to the session that created them](https://github.com/advisories/GHSA-22jm-h49p-29qw) |
| @modelcontextprotocol/sdk | 1.29.0 | high | yes | [MCP TypeScript SDK: One HTTP request within the default size limit could exhaust server memory during validation](https://github.com/advisories/GHSA-46jr-4wx8-v453) |
| @modelcontextprotocol/sdk | 1.29.0 | high | yes | [MCP TypeScript SDK: HTTP server transports and handlers did not limit request body size or JSON-RPC batch length](https://github.com/advisories/GHSA-f897-62hf-6gxq) |
| @modelcontextprotocol/sdk | 1.29.0 | high | yes | [MCP TypeScript SDK: OAuth client could send credentials to an authorization server chosen by the MCP server](https://github.com/advisories/GHSA-6qxp-vccf-f47h) |
| body-parser | 2.2.2 | high | yes | [body-parser vulnerable to Denial of Service via trailing bytes after a compressed request body](https://github.com/advisories/GHSA-27r3-jxmh-p828) |
| cross-spawn | 7.0.6 | high | yes | [cross-spawn: Argument injection on Windows via backslashes before a double quote](https://github.com/advisories/GHSA-m6qr-m48x-3xhh) |
| cross-spawn | 7.0.6 | high | yes | [cross-spawn: Command injection on Windows when the command is not a plain program name or path](https://github.com/advisories/GHSA-w3gc-668g-rf8f) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to server-side request forgery via malformed IPv6 normalization](https://github.com/advisories/GHSA-f65p-4m7j-42xc) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to host confusion via percent-encoded scheme normalization](https://github.com/advisories/GHSA-jqff-g426-hqxp) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to host confusion via backslash authority introducer](https://github.com/advisories/GHSA-7p8r-x3mc-p8w7) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to host confusion via literal backslash authority delimiter](https://github.com/advisories/GHSA-v2hh-gcrm-f6hx) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to host confusion via failed IDN canonicalization](https://github.com/advisories/GHSA-4c8g-83qw-93j6) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to path traversal via percent-encoded dot segments](https://github.com/advisories/GHSA-q3j6-qgpj-74h6) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to host confusion via percent-encoded authority delimiters](https://github.com/advisories/GHSA-v39h-62p7-jpjc) |
| fast-uri | 3.1.0 | high | yes | [fast-uri vulnerable to authority injection via an unvalidated port in serialize](https://github.com/advisories/GHSA-qw65-cvwx-89v3) |
| hono | 4.12.18 | high | yes | [hono: CORS Middleware reflects any Origin with credentials when `origin` defaults to the wildcard](https://github.com/advisories/GHSA-88fw-hqm2-52qc) |
| ip-address | 10.1.0 | high | yes | [ip-address: Address4 decodes leading-zero octets as decimal while resolvers decode them as octal, allowing SSRF and trust-boundary bypass](https://github.com/advisories/GHSA-mwp4-54f8-5fhr) |
| ws | 8.21.3 | high | yes | [ws: Memory exhaustion DoS via unbounded automatic pong responses](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) |
| ws | 8.21.3 | high | yes | [ws: Memory exhaustion DoS via retained backing buffers](https://github.com/advisories/GHSA-rx28-c24h-x234) |
| ws | 8.21.3 | high | yes | [ws: DoS via uncaught TypeError when parsing WebSocket frames](https://github.com/advisories/GHSA-w7p6-25gg-jppr) |
| ws | 8.21.3 | high | yes | [ws: DoS via unaborted decompression after payload limit exceeded](https://github.com/advisories/GHSA-8862-65x6-997w) |
| ws | 8.21.3 | high | yes | [ws: DoS via event loop blocking when parsing WebSocket frames](https://github.com/advisories/GHSA-25qv-j4h4-x525) |
| zod | 4.4.3 | high | yes | [Zod can exhaust memory while validating oversized constrained collections](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |
| zod | 4.3.6 | high | yes | [Zod can exhaust memory while validating oversized constrained collections](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |

Every one of them comes in through the pinned Archon upstream, none through a package
OWF added: the OWF packages' own dependencies (`zod` 4.6.7, `yaml` 2.9.0) match no advisory.
`cross-spawn` and `proxy-addr` arrive via `@modelcontextprotocol/sdk` (and `express` under it),
a peer of `@anthropic-ai/claude-agent-sdk`, which `@archon/providers` and so `@archon/core` load.
Whether each advisory is reachable in the way OWF uses the package has not been assessed one
by one.

## Unresolved risks

1. **Upstream advisories (above).** Not fixed here: the Archon snapshot is pinned and changed
   only by a reviewed upgrade. Moving the lockfile past these versions is an owner decision
   (a new upstream pin, then the baseline and factory suites again).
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
