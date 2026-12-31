# P08-GATE — execution evidence

- **Status:** PASS. Every acceptance case passes against a sandbox forge over a real temporary Git repository. In that repository `main` refuses every push except the forge's own merge.
  - The real components decide every case:
    - PR delivery;
    - PR feedback;
    - the merge queue;
    - forge access, with its roles and the no-self-merge rule;
    - the signed webhook intake;
    - forge recovery;
    - the final evidence gate, over gate rows recorded at real commits.
  - The humans (the approver and the reviewer) are scripted reviews on the forge. No model runs in the gate.
- **Branch / tested commit SHA:** `main`, on top of P08-05 `8ffad363`. CI on `01d5b469` (P08-03 and P08-04) passed both jobs (OpenWorkFactory checks, Upstream Archon baseline). This card's commit follows. Per the owner's order of 2026-12-31, it goes straight to main: no phase PR is opened at this boundary.
- **Added by this card:**
  - **`factory-control/src/test/sandbox-forge.ts`.** A test-only forge client in the upstream contract's shapes, over a real repository with two parts:
    - `origin.git`, a bare repository with a `pre-receive` hook that refuses any push to `refs/heads/main` unless it comes from the forge's merge;
    - `work`, a developer clone that pushes the task branches.
  - **What the sandbox forge serves:**
    - Heads and bases come from `rev-parse`. `behind` comes from `rev-list`, and mergeability from `git merge-tree --write-tree`.
    - A merge is a real squash merge, pushed to main. It is refused if the head or the base differs from the request's conditions.
    - `pr.create` checks `headRevision` against the pushed branch.
    - CI per revision is `pending` until a test sets it.
    - A `lose-after` mode applies the operation and then answers `outcome_unknown`.
    - Nothing leaves the machine.
  - **`factory-control/src/p08-gate.test.ts`:** 2 gate tests, 61 assertions.
- **Acceptance cases (test → result):**
  1. **Gate test "one PR despite a lost answer, a change cycle with review and QA rerun, exact-SHA merge through protected main":**
     1. **Developer run 1 (H1).** A real claim, EXECUTING, a commit on `owf/checkout-label`, and gate rows G2:build, G3:review and G4:qa at H1 from `owf-factory@0.21.2`. The final evidence at H1 is PASS, and the task goes VERIFYING → READY_FOR_USER.
     2. **One PR even with a lost create answer.**
        - The forge creates PR #1 but loses the answer.
        - Delivery reads back by head, giving `source: recovered`, and the task is WAITING_USER_REVIEW.
        - A second delivery gives `source: recorded`.
        - Exactly one PR exists and one `pr.create` was sent. The body names H1.
     3. **Webhook replay ignored.**
        - A signed `opened` event is `applied`.
        - The same delivery id again is `duplicate`.
        - The same body under a new id is `replayed`.
     4. **User change request returns to the developer.**
        - The reviewer (MATE) requests a change and asks a question.
        - Sync gives `changes_requested` → CHANGES_REQUIRED, with the change text.
        - The question is answered once, citing `gate:G4:qa` and the manifest artifact.
     5. **Review and QA rerun.**
        - The task goes CHANGES_REQUIRED → READY (contentChanged).
        - A new claim and run produce a new head H2.
        - Run 1's evidence is refused for H2 (`gate_failed`).
        - G2, G3 and G4 are recorded again at H2, and the final evidence at H2 is PASS.
        - Delivery updates PR #1's body to H2 and the task is WAITING_USER_REVIEW again.
        - A `synchronize` webhook at H2 is applied. A replayed old `opened` stays `replayed`, and the head stays H2.
     6. **Old approval denied.** The owner's approval of H1 leaves the task `waiting`. The owner's approval of H2 moves it to APPROVED, with the approval at H2.
     7. **Pending CI blocks.** The entry is queued. With CI pending, `process` gives `waiting`/`ci_pending`, and main is unchanged.
     8. **No unauthorized merge.** With CI green:
        - The developer is refused with `policy_denied` ("does not hold merge").
        - A release manager acting in the developer's own run is refused with `policy_denied` ("may not merge it").
        - No `pr.merge` was sent.
     9. **The approved SHA merges.** The release manager's `process` gives `merged`/MERGED.
        - Main moved. The reported merge commit equals main, and main's `checkout.js` is H2's content.
        - The single `pr.merge` used the merge credential, `squash`, and exactly the conditions `{head: H2, base: <main before>}`.
     10. **Main protected against bypass.**
         - A direct fast-forward push to main from the developer clone is refused by the hook ("main is protected"), and main is unchanged.
         - The factory never sent a `git.push` operation.
     11. **Nothing duplicated.** Forge recovery reconciles nothing: `{resolved: [], waiting: [], failed: []}`. There is still one PR and one merge, and two user notifications, one per review-ready head.
     - PASS.
  2. **Gate test "red CI and conflicts are blocked, an old approval is denied after a head edit":**
     1. **Red CI blocks.** Tasks a, b and c change the same line, and each is approved at its head. Task a has red CI: it is removed (`ci_failed`) and goes to CHANGES_REQUIRED, and main is unchanged.
     2. **Conflict blocked.** Task b merges. Task c then conflicts with the new main: it is removed (`conflict`) and goes to CHANGES_REQUIRED, and main is unchanged.
     3. **Old approval denied after a head edit.** Task d is approved, and then someone pushes a new commit to its branch:
        - Sync gives `head_moved` with the new head.
        - `validApproval` for the old head is undefined.
        - `enqueue` is refused (`stale_approval`), and main is unchanged.
     4. Only one `pr.merge` was sent in the whole test.
     - PASS.
- **The gate proves itself (mutations on the sandbox forge, `mut.py`, 3/3 caught):**
  - With the hook neutered (`exit 0`), the bypass case fails.
  - With CI defaulting to green, the pending-CI case fails.
  - With every PR reported mergeable, the conflict case fails.
- **Commands (from `vendor/archon`; all exit 0):**

  | Command | Result |
  | --- | --- |
  | `bun test --preload ../../scripts/test-preload.ts src/p08-gate.test.ts` (factory-control) | 2 pass, 0 fail, 61 expect() calls |
  | `bun test --preload ../../scripts/test-preload.ts` (factory-control) | 256 pass, 0 fail |
  | `bunx biome check` on the two new files | clean |
  | `bun run type-check` | 0 errors |
  | `bun run check:package-edges` | passed |
  | `bun scripts/check-{sdk-type-drift,test-cleanup-drift,mock-modules,git-exec}.ts` | all passed |

  The 7 shell tests (`scripts/tests/{owf-factory,owf-m02-gate,verify-upstreams,check-spec-kit,factory-pack,owf-profile,smoke-durable-workflow}.test.sh`) all pass.
- **Limitations:**
  - **Live GitHub verification is pending.** The gate runs against a sandbox forge on a local repository, not against github.com. The forge contract shapes are the upstream `@archon/forge` ones, but no live forge action was authorized.
  - **Branch protection is a hook here.** The sandbox's `pre-receive` hook models it. Real GitHub branch protection and required-check settings must be configured on the target repository, and that verification is pending with the rest of the live check.
  - **Carried since P07-02b:** no network isolation for QA runs.
- **Next ID:** P09-01 (M09 — Deployment and verification).
