# P07-GATE — execution evidence

- Status: PASS. Every acceptance case passes on a real web app fixture and a real backend fixture, with real commits, in real Chromium. The PO, developer and reviewer answers are scripted, because no model runs in the gate. Every check that decides is the real one:
  - the build runner;
  - the independent review gate, with its grounding;
  - Playwright through the QA web runner;
  - the visual review;
  - the regression runner on a fresh database;
  - the docs check;
  - the final evidence gate.
- Branch / tested commit SHA: `main`, on top of P07-08 `b7d08c09`. CI on `b7d08c09` passed both jobs, and CI on `fe1c9c82` passed too. This card's commit follows.
- **Added by this card:**
  - `factory-control/src/p07-gate.test.ts`: 3 gate tests, 93 assertions.
  - The fixture `factory-adapters/src/test/fixtures/gate-web`: the invoices page, its Playwright test of the open total, and `docs/guide.md`.
  - Two pieces the gate showed were missing:
    - **`webDefects(result, {changeId, commit, executor})`** (`qa-web.ts`). The QA web runner kept each failure's evidence but did not turn failures into defects, so a browser failure could not enter the repair loop. Each failed test is now a `qa` defect with:
      - reproduction steps;
      - expected and actual;
      - the browser build;
      - evidence from the reporting step (evidence, log, report, screenshot, trace);
      - a fingerprint per test.
    - **`finalEvidenceGate(...).require({...})`** (`final-evidence.ts`): the seam that publishing (the M08 ready PR, a delivery) must pass. It needs the run's latest `final-manifest`, intact, about the exact head, with no gate row recorded after it. Otherwise it refuses with `gate_failed`.
  - The guide [docs/guide/engineering-gates.md](../../guide/engineering-gates.md) gained both.
- Acceptance cases (test → result):
  1. **Web app, end to end.** Gate test "web app: …":
     1. **PO question.** The PO asks one unresolved question (`What amount does Add invoice add?`): one item is asked and none reused.
        - The task is not READY, and a developer claim is refused.
        - Nothing resumes until the owner answers in the inbox. Then the task resumes, is refined again, and becomes READY with the spec.
        - The developer claims it.
     2. **h1, review defect.** The developer adds the total with three mistakes: HTML from the address via `innerHTML`, string concatenation of the amount, and a pale `.total` colour.
        - G2 passes.
        - A misquoting reviewer is refused (`validation_failed`).
        - The independent reviewer reads `index.html` through its read-only tools and returns a grounded blocker on the `innerHTML` line. G3 is FAIL, routed to the developer (review, attempt 1), and the task goes to CHANGES_REQUIRED.
     3. **h2, QA bug.** The note is now set as text.
        - G2 passes and the fresh review passes.
        - QA in Chromium fails `adding an invoice raises the open total`. `webDefects` gives one major defect whose actual names `60.00`. It is routed to the developer (qa, attempt 1).
        - The final evidence at h2 is FAIL (`failed G4:e2e`, `missing G5:visual`, `missing G6:docs`), and `require` refuses.
     4. **h3, design finding.** The amounts are now added as numbers.
        - G2, review and QA pass. The QA defect is resolved on h3.
        - The visual review fails with a major contrast defect on the total, routed to the developer (design).
     5. **h4, docs not aligned.** The total now uses the text colour.
        - G2, review, QA and design pass (design advances G5).
        - The docs check fails: `not_aligned` (index.html changed, docs/guide.md did not). The loop's gates are G2–G5 PASS and G6 FAIL.
        - The final evidence at h4 is FAIL (`failed G6:docs`).
     6. **h5, docs update.** The documentation role updates the guide, quoting the button as an `owf-example` of `index.html`.
        - This docs-only commit voids G2–G6 (`invalidated` = all five), and the final evidence at h5 is BLOCKED, all stale.
     7. **h5, everything again.** All checks rerun on h5 and pass; G6 has no problems.
        - The loop shows all five gates PASS and is not escalated.
        - The final evidence at h5 is PASS. Its manifest is for h5, with five rows from their executors: build, factory, qa-runner, design-runner, factory.
        - The manifest includes the build log, gate evidence, gate records, design review, screenshots and reports. Every digest equals the stored artifact's.
        - The known gap (no network isolation) is carried.
        - `require` at h5 returns the manifest hash; `require` at h4 refuses.
     8. **Reviews.** The reviewer saw h1 (return), then h2, h3, h4 and h5 (approve).
     - PASS.
  2. **Backend fixture verifies integration tests.** Gate test "backend: …", on the `qa-api` fixture (Bun HTTP API with bun:sqlite and JUnit reports), run with `regressionRunner` on a fresh database and seed copy:
     - h1: the unit and API suites pass, with nothing not run and nothing uncovered. The final evidence (`G4:unit`, `G4:api`) is PASS, and the manifest lists both JUnit reports.
     - h2 drops the amount check: `api: rejects a non-positive amount` fails as a defect. The final evidence is FAIL (`failed G4:api`), and `require` refuses.
     - PASS.
  3. **Deliberately failed required test, timeout, missing review: no ready PR.** Gate test "a failing required test …":
     - **A failing required test:** `unit` fails, `slow` after it is NOT_RUN, and the review is missing. The final evidence is FAIL (`failed`, `not_passed`, `missing`), and `require` refuses.
     - **The test fixed, a timeout:** the 1 s step is killed (BLOCKED, with a signal). The final evidence is BLOCKED (`not_passed G2:slow`, `missing G3:review`).
     - **A self-review:** a review recorded by the developer's own agent is `untrusted_executor` (FAIL).
     - **A trusted review:** the timeout still stands, so `require` refuses. No `final-manifest` artifact exists for the run.
     - PASS.
  4. **Designer finding routes the fix:** case 1, step 4 (h3 → h4). Also `design-routing.test.ts`. PASS.
- **Gate-level mutations**, run against `p07-gate.test.ts` alone and each reverted automatically: **8 of 8 failed a gate test.** Each one removed or broke one of these:
  - G6 invalidation on a new commit;
  - stale-row rejection;
  - untrusted-executor rejection;
  - web defects (none returned);
  - the contrast check;
  - the docs alignment rule;
  - the review grounding refusal.
  - **Fixes during the gate run:** two mutations survived at first, untrusted executor and review grounding. The gate now records a self-review and runs a misquoting reviewer.
- **Card mutations** (on green suites):
  - `require()`: 6 of 6 caught, covering no manifest, another head, later rows, the time filter, digest refusal and latest-manifest choice.
  - `webDefects`: 5 of 5 caught. A sixth (`failures.length === 0`) was equivalent and was removed.
- Commands (from `vendor/archon`, Bun 1.4.5, Node 25, Chromium headless shell 1243):
  - `cd packages/factory-control && bun test --preload ../../scripts/test-preload.ts src/p07-gate.test.ts`: three consecutive runs, each exit 0, 3 pass, 93 assertions.
  - CI-like run, with `PLAYWRIGHT_BROWSERS_PATH` set, `OWF_QA_BROWSER=required` and `LOCALAPPDATA` pointing nowhere: `p07-gate.test.ts` and `design-routing.test.ts`, 5 pass.
  - `bun test` per package, 0 fail in each:

    | Package | Pass | Skip |
    | --- | --- | --- |
    | factory-contracts | 76 | |
    | factory-store | 87 | |
    | factory-control | 254 | |
    | factory-adapters | 273 | 1 (live Atelier) |
    | factory-cli | 10 | |
    | factory-inference | 155 | 4 (env-gated live tests) |

  - `bunx biome check`: clean.
  - `bun run type-check`: passed.
  - `bun run check:package-edges`: passed.
  - The 4 drift checks: exit 0.
  - The 7 shell tests: exit 0.
  - **G6 on this repository:** this card's candidate commit (`aa317335`, base `b7d08c09`) gave PASS with no problems.
- Phase PR: none. The owner's order of 2026-12-31 is to commit each card straight to `main` without PRs. This gate's commit goes to `main`, and CI on it is checked after the push.
- Limitations:
  - **Scripted agents.** The PO, developer and reviewer are scripted. The gate shows what the factory does with their answers, not the quality of a model's review.
  - **No GitHub yet.** "No ready PR" is shown at the seam, by `require` refusing. GitHub publishing is M08.
  - **Not wired into a workflow command yet.** The checks are not yet wired into the Archon workflow or `scripts/owf`.
  - **Network isolation (P07-02b):** QA, visual and browser runs are not network-isolated. The manifest carries this as a known gap.
- Next ID: P08-01a
