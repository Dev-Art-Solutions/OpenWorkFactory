# P09-GATE — execution evidence

- **Status:** PASS for every acceptance case of this gate. M09 is not fully closed: P09-02, the Dev Art deployment adapter, stays BLOCKED on its connector contract (see [P09-02](P09-02.md)). The owner chose on 2026-12-31 to continue on the local staging provider. No case below depends on P09-02.
- **Branch / tested commit SHA:** `main`, on top of P09-04 `7709ef70`. CI on `2fc9278f` passed both jobs; CI on `7709ef70` was running when this card was written. This card's commit follows. Per the owner's order, it goes straight to main with no phase PR.
- **Added by this card:**
  - **`factory-control/src/p09-gate.test.ts`:** 1 gate test, end to end, 49 assertions.
    - **Merging:** tasks are delivered, reviewed, approved and merged by the real P08 components over the sandbox forge. That is a real repository whose main only the forge's merge may change.
    - **The artifact:** built from the merge commit itself, as every file of its tree, and addressed by its sha256.
    - **Staging:** the real local staging provider.
    - **The version probe:** reads the live release and hashes its file.
    - **The health check:** reads the deployed app's checkout label, and writes nothing.
    - **Production:** a fixture that only records calls. No real target is reachable from this session.
  - **`factory-control/src/test/forge-factory.ts`:** the P08 factory moved out of `p08-gate.test.ts` so both gates share it. P08-GATE is unchanged and still passes (2/2).
- **Acceptance cases (test → result):**
  1. **Staging deploys one exact digest.**
     - The merged task's merge commit equals main.
     - Asking to deploy it as another commit (`main~1`) is `policy_denied`.
     - The provider's single deployment names exactly the merge commit and the digest of the artifact built from it.

     PASS.
  2. **A retry after a lost response does not duplicate.**
     - The provider starts the deployment and the answer is lost (`retryable`). The task is DEPLOY_PENDING and the provider has 1 operation.
     - The retry reconciles to that same operation, and so does the `reconcile` sweep afterwards.
     - The provider still has 1 operation.

     PASS.
  3. **Pending is not success.**
     - The task stays DEPLOYING through pending and running.
     - Verification answers `deployment_in_progress`, then `smoke_pending` while the health check runs.
     - The task stays POST_DEPLOY_VERIFY.

     PASS.
  4. **Successful verification marks the task done and updates it.** The running release is the merge commit with digest d1, the health check passes, and the task is DONE in the store. PASS.
  5. **A simulated health failure creates an incident and blocks Done.**
     - A second merged change empties the checkout label. Its deployment succeeds, but the health check fails: `smoke_failed`.
     - The task goes to ROLLBACK_REQUIRED, never DONE, with a rollback proposed to the first release (its operation, commit and digest).
     - One incident notice is sent. Staging is paused, so a third merged task is refused ("paused").

     PASS.
  6. **Rollback is tested against the safe staging fixture only.**
     - A non-approver is refused.
     - The approver's rollback runs on the local staging provider, and the first release is live again (its commit and digest d1).
     - The approver resumes staging.
     - Across the whole test, staging saw exactly deploy, deploy, rollback.

     PASS.
  7. **Production is denied without authorization.**
     - Without an approval: `policy_denied` ("needs an approval").
     - A non-approver cannot approve.
     - An owner's approval of a different digest does not authorize this one.
     - The production fixture received no call at all, and the task is still MERGED.

     PASS.
- **The gate proves itself (mutations, 7/7 caught):**
  - With no pause check, no reconcile of an existing deployment, or no approval requirement in deployment control, the gate fails.
  - With `running` treated as finished, no in-flight wait or no smoke-pending wait in verification, or no approver check on rollback, it fails too.
- **Commands (from `vendor/archon`, all exit 0):**

  | Command | Result |
  | --- | --- |
  | `bun test --preload ../../scripts/test-preload.ts src/p09-gate.test.ts` (factory-control) | 1 pass, 0 fail, 49 expect() calls |
  | `bun test …` (factory-control) | 261 pass, 0 fail (P08-GATE included) |
  | `bunx biome check` (changed files) | clean |
  | `bun run type-check` | 0 errors |
  | `bun run check:package-edges` | passed |
  | Drift checks (test-cleanup, git-exec) | passed |

  P09-04's runs of the other suites, all drift checks and the 7 shell tests stand. This card changes only factory-control tests and test helpers, plus one `export` on a test type.
- **Limitations:**
  - **No real deployment target.** P09-02 is BLOCKED: there is no Dev Art connector contract, so live deployment verification is pending. Production here is a recording fixture.
  - **Real probes still to come.** The version probe and the health check are implemented against the local release. Real ones arrive with the real provider.
- **Next ID:** P10-01 (M10 — Generic work packs). P09-02 stays open and is resumed when its connector contract is available.
