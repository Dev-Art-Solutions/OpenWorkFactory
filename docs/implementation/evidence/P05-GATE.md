# P05-GATE — execution evidence

- Status: PASS. Every case below passes against the contract fixture and the fake Atelier MCP server. Live verification against a real Atelier is NOT RUN: no access was granted (see P05-06).
- Branch / tested commit SHA: `owf/p05`, on top of P05-06 `4327337f`.
- Added by this card, for one gate case that had no test:
  - **PR update visible.** `AtelierTaskSource.notePullRequest(ref, pr, observedAt)` shows a `PullRequestRef` on the task as one comment per state: state, review, CI, head, merge commit, link, and a marker with the observation time and a state digest.
    - A repeated state posts nothing.
    - An update observed no later than the newest shown posts nothing.
    - Only OWF's own comments count, so a person cannot hide updates with a forged marker.
    - It is mapped as `pullRequestNotes` (`emulated`). Nothing in OWF opens pull requests yet; the delivery adapter of a later milestone calls it.
    - `listDecisions` now shares the comment reader (`listComments`).
  - **Restart after outage.** The new `atelier-restart.test.ts` covers it.
- Acceptance cases (test file → test):
  1. **Task sourced from the authorized workspace and the correct project context.**
     - `factory-control/atelier-intake.test.ts`: "dependencies listed after their dependants are still ingested, in one poll".
     - `atelier-task-source.test.ts`:
       - "pages the whole organization, keeps only the bound project of this organization";
       - "ids are derived from workspace, organization and Atelier id; fields map as documented".
     - PASS.
  2. **Cross-workspace denied.** In `atelier-task-source.test.ts`:
     - "a project not bound here, or another workspace, is a cross-scope reference with no call";
     - "getTask refuses a task of an unbound project or of a child organization";
     - "a task outside the bound projects is not written", "… cannot be asked", "… gets no link";
     - the PR note refusal.

     In `atelier-knowledge.test.ts`: the cross-scope cases. PASS.
  3. **The PO question reaches the correct task, and the answer resumes the run.** In `factory-control/atelier-decisions.test.ts`:
     - "a grouped question is asked on each Atelier task once; one answer resumes every run that asked";
     - "an answer from someone who is not an answerer settles nothing".

     In `assistant.test.ts`: approvals proposed, then confirmed by the person. PASS.
  4. **Artifact ref and PR update visible.** In `atelier-task-source.test.ts`:
     - "an artifact is a task comment with its size, hash and scoped console link; once per key";
     - "each new state is one comment; repeats and late older updates post nothing".

     In `atelier-status.test.ts`: "review and done reach Atelier …". PASS.
  5. **Duplicate and out-of-order updates are harmless.**
     - `atelier-writeback.test.ts`: "a duplicate event (same key) is one outbox row and one write"; "redelivery after a crash between the write and the mark is a no-op".
     - `atelier-intake.test.ts`: "a second poll is all duplicates; a change in Atelier is one update".
     - `atelier-status.test.ts`: "an outage is recovered from; a status OWF has already left is not written late".
     - The PR note test: a late older update posts nothing.
     - The contract suite's idempotency case.
     - PASS.
  6. **A knowledge proposal is not auto-approved.** In `atelier-knowledge.test.ts`:
     - "a proposal is a private richtext document of the project, never approved by proposing";
     - "unapproved exclusion: …".

     PASS.
  7. **A restart after a network outage delivers the outbox once.** In `factory-control/atelier-restart.test.ts`, "an update queued during an outage lands exactly once after the process restarts":
     - process 1 records the update and fails on the outage;
     - process 2 has a new database connection and a new client and source, with an empty ledger;
     - it delivers 1 write, and an hour later it delivers nothing more. The row ends `dispatched` after 2 attempts.

     PASS.
  8. **Claims: the exact limitation is reported.**
     - Atelier has no claim or lease. `claimTask` and `releaseClaim` are `unsupported`, `atomicClaim` is false, and the guard refuses both with `missing_capability`.
     - OWF claims locally with its own fenced lease (architecture §4.3). Distributed atomicity with Atelier is **not** claimed: a person can still move an Atelier task that OWF is running.
     - The status write-back is a compare-and-set, so such a change surfaces as a kept `version_conflict` and is never overwritten.
     - PASS, as a documented limitation.
- Command(s), exit status and relevant output (from `vendor/archon`, with bun 1.4.5):
  - `factory-adapters` `src/`: 198 pass, 1 skip (the real-Atelier test, no credentials), 0 fail, three consecutive runs.
  - `factory-control` `src/`: 85 pass, 0 fail, three consecutive runs.
  - `factory-contracts`: 74/0. `factory-store`: 87/0.
  - Mutation checks for this card, each reverted and confirmed:
    - Dropping the observation-time comparison failed the late-update case.
    - Counting anyone's comments failed the forged-marker case.
  - `bun run type-check`: passed (2 tasks), after fixing a literal type in the new PR test. `bunx biome check`: no fixes. `bun run check:package-edges`: passed. The four drift checks exit 0.
  - From the repository root, `scripts/tests/*.test.sh` exited 0 for all 7 scripts: `owf-factory`, `owf-m02-gate`, `verify-upstreams`, `check-spec-kit`, `factory-pack`, `owf-profile` and `smoke-durable-workflow`.
- Known limitations carried into M06:
  - **No live verification yet.** Every result comes from the fixture taken from Atelier's source at `dd2d321` and a fake that follows it. The read-only live check is ready (`atelierLiveCheck`, env-gated), and live mutation needs the owner's authorization.
  - **Emulated through comments:** questions, answers, artifact links and PR notes. Atelier has no objects for them, and a task's comments are readable only up to 500.
  - **No events.** Changes are found by polling; notifications are a hint.
  - **External assistants:** no HTTP or MCP endpoint is exposed yet, and the grants are configuration.
- Next ID: P06-01.
