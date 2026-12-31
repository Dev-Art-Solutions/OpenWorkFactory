# Engineering gates

This guide describes the engineering-team checks that exist in the code today (milestone M07). They are library functions in the vendored Archon packages, covered by tests. No `scripts/owf` command runs them yet, and none of them talks to a model provider: an agent's output comes in as data, and the checks decide.

| Gate | What passes it | Code |
| --- | --- | --- |
| G3 review | An independent reviewer approves the exact head | [review-run.ts](../../vendor/archon/packages/factory-control/src/review-run.ts) |
| G4 QA | The full regression suite and the browser tests pass on that head | [qa-regression.ts](../../vendor/archon/packages/factory-adapters/src/qa-regression.ts), [qa-web.ts](../../vendor/archon/packages/factory-adapters/src/qa-web.ts) |
| G5 design | The running UI meets the approved design guidance | [visual-review.ts](../../vendor/archon/packages/factory-adapters/src/visual-review.ts), [design-guidance.ts](../../vendor/archon/packages/factory-control/src/design-guidance.ts) |
| G6 documentation | The docs follow the change, and their links and examples hold | [docs-check.ts](../../vendor/archon/packages/factory-adapters/src/docs-check.ts) |
| Final evidence | Every required check above has trusted, intact evidence about the exact head | [final-evidence.ts](../../vendor/archon/packages/factory-control/src/final-evidence.ts) |

Every result names the commit it is about. A result about any other commit is refused.

## Independent review (G3)

- **Who may review.** The reviewer must be a different role from the author and must declare its independence. It runs read-only, in a different run, session and instance from the author. If any of these fails, the review is refused with `policy_denied`.
- **What it sees.** It reviews a packet: the spec (by content hash), the task, the base and head commits, and the changed files.
  - If any of these moved before the review was saved, the review is refused with `conflict`.
  - If the tree changed during the review, it is refused with `gate_failed`.
- **Blocking findings.** A blocking finding must quote the exact line it is about, with its file and line number. The factory works out each finding's fingerprint (file and requirement) itself; it does not take the reviewer's.
- **Verdicts.** `approve` is PASS, `return` is FAIL, and `replan` or `ask` is BLOCKED.

## The repair loop

A failed review, QA run or design check goes back to the developer as structured items. After each fix, the change goes through review again before QA or design run again. The default limits are:

```ts owf-example=vendor/archon/packages/factory-control/src/repair-loop.ts
export const DEFAULT_REPAIR_LIMITS: RepairLimits = { perStage: 3, totalCycles: 8, repeatLimit: 2 };
```

The loop escalates to a human in three cases:

- a stage runs out of attempts;
- the total number of cycles is used up;
- the same failure fingerprint keeps coming back.

Once a change is escalated, it takes no more results.

A QA or design result counts only if G3 passed on the same head. Every new commit voids the results recorded for G2 to G6, so they must run again on the new head. That includes a commit that only changes docs.

## QA (G4)

**Preflight.** Before a run, preflight checks four things:

- the project's pinned Playwright runner;
- an installed Chromium;
- a scratch folder;
- a free loopback port.

If anything is missing, the result is BLOCKED, and so is a run whose report is missing or unreadable. Neither is ever reported as a pass.

**Browser tests.** These run from an isolated copy of the worktree. Each failure keeps its screenshot and trace as artifacts, and becomes a defect for the repair loop: how to reproduce it, what was expected and what happened, the browser build, and its evidence.

**The regression run.** This runs every suite in the project's QA inventory. Each suite must be a required step that produces a JUnit report.

- Each run gets a fresh database file in `OWF_QA_DB`, and a copy of the seed in `OWF_QA_SEED`.
- A policy that points at a database server is refused.
- Failures become defects, and coverage is recorded as an artifact.

## Design (G5)

**Design guidance.** The design guidance is a knowledge item: palette, typography, breakpoints, contrast and touch-target rules. Only an approved, unexpired version is loaded, and a check pinned to an older version is refused (`stale_approval`). Changing the guidance voids G5.

**Running the visual review.**

1. The project's approved visual policy starts the app, without a shell and on an assigned port.
2. OWF's driver opens each page at each breakpoint and keeps a full-page screenshot.
3. The driver reports these problems:
   - contrast;
   - colours outside the palette;
   - touch targets that are too small;
   - horizontal overflow;
   - a missing page language, alt text or control name.

## Documentation (G6)

A docs policy maps source areas to the docs that describe them. The check runs on a clean worktree at the exact commit, and fails when:

- a changed area has none of its docs changed;
- a relative link in any of the docs points to a file that is not in the commit, or to a heading that does not exist;
- a code block marked `owf-example=<path>` does not appear word for word in that file. The block above is one, so changing those limits without this guide fails the gate;
- a `json` code block does not parse.

External links are listed, not fetched. The result includes a manifest of every doc at the commit (path and sha256) and a hash bound to the commit.

## Final evidence

Each check leaves a row in the run's gate results. The build runner writes rows for G2 and G4, and the visual review writes one for G5. Review and documentation results are recorded by [gate-record.ts](../../vendor/archon/packages/factory-adapters/src/gate-record.ts), together with a record that binds each result to its commit.

The approved final evidence policy names two things:

- the rows a change needs, such as `G2:build`, `G3:review` and `G6:docs`;
- the executors whose rows count.

For each required row, the gate takes the latest result about the exact head. The result is BLOCKED when a check is missing, only ran on an earlier commit, or has not finished, because these can still be run. It is FAIL when:

- a check failed, or was skipped without the policy allowing it;
- a check was run by an executor the policy does not trust;
- a check has no evidence, or none that binds it to the head;
- an artifact is gone, belongs to another run, or no longer matches its digest;
- a record contradicts its row: another commit, gate, status or executor, or a build log that is not the one its evidence recorded.

On PASS, the gate saves a manifest of the head. It lists each check with its artifacts and their digests, the known gaps, and the privacy flags (the highest sensitivity, and the confidential or restricted artifacts).

Nothing may be published (a ready PR, a delivery) without that manifest. Before publishing, the gate's `require` step checks that the run's latest manifest is intact, is about the exact head, and has no gate result recorded after it. Otherwise it refuses with `gate_failed`.

## Known limits

- QA, visual and browser runs are not network-isolated. No Archon backend offers both non-root execution and no egress.
- The gates are not yet wired into a workflow command.
