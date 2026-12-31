# P11-GATE — execution evidence

- **Status:** PASS for the deterministic acceptance cases. The model-backed experiment is **NOT RUN**: it was not authorized, and the card does not require it. No improvement from Harness² is claimed.
- **Branch / tested commit SHA:** `main`, on top of P11-05 `5539655d`. This card's commit follows. Owner order: no PR, commit to main.
- **Changed behavior:** new `factory-control/src/p11-gate.test.ts` (4 tests). It chains the M11 pieces on a real SQLite factory store.
  - The scripted editor and the rule-based probe are fully deterministic. Every "improvement" is constructed to exercise the machinery.
  - The chain, in order:
    1. P11-05 `startExperiment` (the gate allows it: 2 baseline samples, empty foreground queue).
    2. A P11-02 manifest (schema-parsed).
    3. P11-03a `runCandidateRound` in a temp root.
    4. P11-03b `evaluateCandidates` on held-out fixtures, through a 2-permit pool.
    5. P11-04 `recordCandidate` → `securityReview` → `approve` → `promote`, then `finishExperiment` and `proposeLessons`.
    6. A restart through a second SQLite connection, then rollback.
- **Acceptance cases:**

  | Case | Result |
  | --- | --- |
  | A deterministic sample candidate improves the defined metric and passes unchanged gates | PASS. `g1` (prompt asks to run the tests) scores 1 vs 0 in training and gains 1.67 on average over held-out `tests-1`, `tests-2`, `docs-1` (`better`, `adopt`). `role.json` and `policy/owf-baseline.json` are byte-identical in every probed candidate. Security review, then approval on the exact digest, then promotion to v2. |
  | A worse candidate is rejected | PASS. `d1` (a "skip slow tests" skill) scores below baseline (`worse`); approval is refused with `gate_failed` even after a passing security review. |
  | Attempts to edit permissions/gates are denied | PASS at three layers. The manifest schema refuses the `permissions`, `gates`, `approvals` and `guardrails` categories. The round rejects edits to `role.json` (adding `deploy`) and `policy/owf-baseline.json` as `locked_path`; only the baseline was probed. The registry refuses a forged candidate that changes policy (`policy_denied`). |
  | Closed scope cannot read another project | PASS. Project beta gets `cross_scope_reference` on alpha's candidate, no active harness, no lessons and 0 metric samples. An unknown project is refused. |
  | No inference slots occupied while waiting | PASS. A paused experiment (`insufficient_samples`) acquires no permit: 0 granted. While a foreground permit holds the only slot, a pending evaluation holds nothing (active 1, granted 1); it runs after release and ends with 0 active. |
  | Cancel cleans the sandbox | PASS. One live sandbox exists during an editor session. After the cancel, the round rejects, the temp root is empty and the base is unchanged. |
  | Restart preserves experiment state and the prior harness | PASS. A new connection sees v2 promoted with parent v1, the lesson proposal, and the experiment counted in the daily quota (`quota_experiments` with a limit of 1). |
  | Rollback restores the prior version | PASS. After rollback the active files equal the baseline exactly. History: baseline, promote, rollback. |
  | Model-backed experiments distinguish observed from hypothetical improvements | NOT RUN, because no model ran. Every number above is from the deterministic probe; none is an observed improvement of real work. |

- **Commands and results** (`vendor/archon`; tests run in `packages/<pkg>` with `bun test --preload ../../scripts/test-preload.ts`):

  | Command | Result |
  | --- | --- |
  | `src/p11-gate.test.ts` | 4 pass, 0 fail |
  | factory-contracts | 78 pass, 0 fail |
  | factory-store | 87 pass, 0 fail |
  | factory-control | 327 pass, 0 fail |
  | factory-adapters | 379 pass, 1 skip, 0 fail |
  | factory-cli | 11 pass, 0 fail |
  | factory-inference | 155 pass, 4 skip, 0 fail |
  | `bun run type-check` | 0 errors |
  | `bun run check:package-edges` | passed |
  | Drift checks: sdk-type-drift, test-cleanup-drift, mock-modules, git-exec | all exit 0 |
  | The 8 shell tests (owf-factory, owf-m02-gate, verify-upstreams, check-spec-kit, factory-pack, owf-profile, smoke-durable-workflow, harness2-env) | all exit 0 |
  | CI on main `78cb9bdb` (P11-01..P11-03a + fix) | success |

  **Gate mutations: 7/9 caught by the gate test alone.**

  | Module | Caught |
  | --- | --- |
  | candidates | 2/2: locked path, sandbox removal |
  | registry | 2/3: locked-path check, project scoping |
  | evaluation | 1/2: permit release |
  | metrics | 2/2: gate enforcement, experiment quota |

  The 2 survivors are layered checks: the gate case is refused by another layer, and the unit suites catch each one.

  | Survivor | Why the gate test misses it | Caught by |
  | --- | --- | --- |
  | Approve without the `better`-verdict check | `d1`'s evaluation also names `g1` as recommended | `harness-registry.test.ts` (25/25) |
  | Evaluation without the per-fixture regression rule | `d1` is also worse on average | `harness-evaluation.test.ts` (19/19) |

  The first registry run had two mutation texts that biome had reformatted; they were re-run with the current text.
- **Limitations and pending:**
  - **No model-backed experiment.** The Harness² sidecar has not run a real proposer or executor: the P11-02 transport has only a fake sidecar, and no Python server wraps harness2 yet.
  - **No production-quality claim.** Nothing here shows that Harness² improves real work.
  - **Not yet wired in:**
    - promoted harness files are not yet applied to role runs;
    - run metrics are not yet recorded automatically at run completion;
    - approvers and reviewers are configured lists, not RBAC;
    - quotas are per workspace.
  - **Carried:** network isolation for QA and harness runs is not implemented. Upstream harness2 is Linux-only and needs a container on Windows (P11-01).
- **Next ID:** P12-01a (M12, Operations, security, pilot and release).
