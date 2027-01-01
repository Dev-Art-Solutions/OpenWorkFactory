# P12-GATE — execution evidence

- **Status:** PASS. Every acceptance case below passes. The public release of 0.1.0 is **not** made: the owner approves it separately.
- **Branch / tested commit SHA:** `main` at P12-06 `08759ff7`. This card's commit follows. Owner order: no PR, commit to main.
- **Changed behavior:** none in code. This card runs the phase acceptance and records the results. The initial roadmap ends here: `NEXT.md` is set to DONE, with P09-02 still BLOCKED.

## Acceptance

| Case | Result | How |
| --- | --- | --- |
| A fresh user can run the local demo with no Atelier or hosted provider | PASS | A fresh clone of `main` from GitHub (`08759ff7`) into an empty folder, with `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `GH_TOKEN` and `DATABASE_URL` unset and a new empty `OWF_HOME`. `bash scripts/install.sh` → exit 0 (pinned sources verified, frozen install, doctor: required checks pass). `bash scripts/owf-demo.sh` → exit 0 (workspace, backlog with a dependency, claim, evidence with deliver disabled, approval, delivery, stale approval refused, doctor). `owf version` → 0.1.0. CI also runs the M02 gate in a network namespace with no network. |
| Complete engineering and research workflows on fixtures | PASS | `p07-gate.test.ts` (engineering: real web and backend fixtures, real commits, real Chromium; G2 build, independent review, repair, QA, design, docs, final evidence), `p10-gate.test.ts` (research: collect, fact check, analysis, writer, editor, approval of the digest, local delivery) and `factory-control`'s `security-boundaries.test.ts`: 13 pass, 0 fail. The engineering path also ran with a real model in the supervised pilot (P12-05), and the owner approved its four results. |
| Survive restart | PASS | `bash scripts/tests/owf-recovery-suite.sh` → 13 classes, 0 failed (outage at every statement, SIGKILL, 429, lost answers, CI wait, cancel). `owf-m02-gate.test.sh` → 42 passed. |
| All required security gates pass | PASS | `factory-adapters` `security-boundaries.test.ts` → 10 pass. `owf-supply-chain.test.sh` → 13 passed (license policy, action pins). The license check on the real tree → exit 0. The plugin gate (`owf-profile.test.sh`) → 26 passed. The sandbox egress probe ran live in P12-03b. |
| No P0/P1 outstanding | PASS (with the assessment below) | No open issue or pull request on GitHub. No card has FAIL evidence. The only BLOCKED card, P09-02, is an unavailable external contract, not a defect. |
| Live adapters list: verified vs pending | PASS | [Capability matrix](../../capability-matrix.md): 42 capabilities, of which 6 are `verified live`, 26 `verified locally`, 7 `contract only`, 2 `pending` and 1 `blocked`, each citing its evidence. |
| Release artifact checks pass | PASS | `bun scripts/release-check.ts` in the fresh clone: version, release files, notices, links, quickstart commands and the capability matrix all PASS. `release-check.test.sh` → 15 passed. `upstream-update.test.sh` → 23 passed. |

## P0/P1 assessment

The plan has no written severity scale, so this gate uses one:

- **P0:** data loss, a broken approval or scope boundary, a leaked secret, or a local demo that does not run.
- **P1:** a required gate that can be bypassed, or a known vulnerability that an attacker can reach through the way OpenWorkFactory uses it.

Findings:

- **No P0.** All gates and boundaries above pass. The one data-loss risk found in this phase, migrating with no backup, was fixed in P12-06.
- **The two critical upstream advisories in the factory runtime are assessed as not P1.** This is my assessment from the lockfile and the source, not a proof:
  - **`proxy-addr` 2.0.7** comes through `express` 5.2.1, which comes through `@modelcontextprotocol/sdk` 1.29.0, which comes through `@anthropic-ai/claude-agent-sdk`. No source file in `vendor/archon/packages` imports `express` or the SDK's express server helpers: the Archon server is Hono. So the trust-proxy code is not loaded.
  - **`cross-spawn` 7.0.6** is the MCP SDK's own copy, used by its stdio client to start an MCP server command. The command comes from the operator's configuration, not from a task, a model answer or a repository. The advisories are about Windows batch files and argument quoting. An attacker would first need to change the operator's MCP configuration, and tool enablement is gated (P10-05, P12-03b). The rest of the tree already resolves `cross-spawn` 7.1.2.
  - Both advisories stay open risks in [Isolation and supply chain](../../security/isolation-and-supply-chain.md). They are fixed by an upstream update ([Upstream updates](../../operations/upstream-updates.md)), which is the owner's decision.

## Other checks run

| Command | Result |
| --- | --- |
| `bun test` in each factory package | contracts 78 pass; store 91 pass; adapters 395 pass, 1 skip; cli 40 pass, 4 skip; control 349 pass, 4 skip; inference 159 pass, 4 skip; 0 fail anywhere. The skips are env-gated live tests and PostgreSQL, which CI runs. |
| `bash scripts/tests/smoke-durable-workflow.test.sh` | 15 passed |
| `bash scripts/tests/factory-pack.test.sh` | 5 passed |
| `bash scripts/tests/owf-factory.test.sh`, `owf-install.test.sh` (`OWF_TEST_INSTALL=1`) | 23 and 11 passed (P12-06, same tree) |
| Release content scan (07-security: no personal or private files, no test credentials) | No email address or real credential in the tracked files outside the upstream trees. The token-shaped strings in `registry.test.ts`, `forge-access.test.ts` and `security-boundaries.test.ts` are made-up values for the secret detectors. Evidence files name local scratch paths (`D:\tmp\…`), which are not personal data. |
| CI on `main` at `08759ff7` (run 53185135581) | OpenWorkFactory checks: success; Upstream Archon baseline: success |

## Limitations

- **Owner decisions before a public release:**
  - approve and cut 0.1.0: tag, GitHub release notes, any package;
  - turn on GitHub private vulnerability reporting (it is off; `SECURITY.md` names it);
  - the upstream update that would clear the advisories.
- **Carried from earlier gates:** 7 capabilities are `contract only` and need live access (Atelier, live GitHub, OpenScale, the generic OpenAI-compatible provider, InferHub rankers, publishing channels, Harness²). There is no sandbox for risky roles, and no network isolation for QA and Harness² runs.
- **P09-02** stays BLOCKED until the Dev Art deployment connector contract exists.

## Next ID

DONE: the initial roadmap is complete. Wait for the owner's release decision.
