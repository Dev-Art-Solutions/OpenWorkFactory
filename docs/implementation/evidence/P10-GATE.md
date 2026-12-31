# P10-GATE — execution evidence

- **Status:** PASS.
  - **Pending:** the actual model smoke. The card runs it only when authorized, and no authorization was given; every case ran with fake inference.
  - **Carried:** P09-02 stays BLOCKED (no Dev Art deployment connector contract).
- **Branch / tested commit SHA:** `main`, on top of P10-05 `5342198f`. This card's commit follows.
- **Changed behavior:** `factory-control/src/p10-gate.test.ts` (3 tests) runs the phase acceptance cases end to end on a real SQLite factory store.
  - Model answers come from `FakeModelSlots`: two slots, held only during a call, with every answer scripted.
  - No provider is called. factory-control tests may not import factory-inference (package edges), so the slot pool is in-test, as in P03-GATE.
- **Commands (from `vendor/archon` unless noted, all exit 0):**

  | Command | Result |
  | --- | --- |
  | `bun test … src/p10-gate.test.ts` (factory-control) | 3 pass, 0 fail |
  | Full suites | factory-contracts 76/0; factory-store 87/0; factory-control 299/0; factory-adapters 374/0 (1 skip); factory-cli 11/0; factory-inference 155/0 (4 skip) |
  | `bunx biome check` (changed files) | clean |
  | `bun run type-check` | 0 errors |
  | `bun run check:package-edges` | passed |
  | 4 drift checks | passed |
  | 7 shell tests (repo root) | all exit 0 |
  | Gate mutations (one at a time, gate test only) | 7/7 caught: snapshot check, tool check, loop check, publish approval, delivery approval, correction resolution, pack workflow validation |

- **Acceptance results:**

  | Case | Result |
  | --- | --- |
  | Same scheduler runs engineering + research + writing concurrently, two model slots | PASS. One `dispatch` round (max 4 active runs) started 2 engineering tasks (`build@1`), the research task (`research-report@1`) and the content task (`content@1`), with nothing waiting. The four workers ran concurrently over the two fake model slots: peak 2, never more. Calls of different kinds overlapped in the slots, and all three kinds made calls. Afterwards every run moved to VERIFYING and released its claim; no slot stayed held. |
  | Research task delivers a cited report without Git | PASS. The flow was collect → independent fact check → analysis → writer → editor → user approval of the digest → `LocalDeliveryAdapter` to a local folder. The delivered `report.md` is byte-equal to the rendering, with numbered citations, the dated and undated sources, and the snapshot digests. Delivery before approval was `policy_denied`. No `.git` exists in the run's root. |
  | Editor feedback triggers repair | PASS. The editor's review of v1 asked for correction E1 on P2. The workflow's `corrections` outcome routes back to `write`, so the writer was called again. v2 resolves E1 and `checkCorrections` is clean. A revision ignoring the editor is `unresolved_correction`. The editor then approved v2. |
  | Missing source fails the evidence gate | PASS. The first notes cite S2 with a snapshot that was never stored, so `factCheckVerdict` is FAIL with `notes_problem: snapshot_missing (S2)`. The workflow's `failed` outcome returns to `collect`; the second collection passed. |
  | Content cannot invoke GitHub/deployment unless authorized | PASS. **Tools and operations:** the content workflow uses no git/forge/deploy/shell tool. The resolved writer, editor and fact checker roles are refused `forge.pr.read`, `forge.pr.review`, `git.push_branch`, `deploy.status` and `shell.exec`, and the operations deploy, merge, push_default_branch and approve. **Deployment:** a deploy request for the content task under a deploy policy is `gate_failed`, because it was never merged through the queue. **Publishing:** refused (`policy_denied`) with no approval and with an approval attempted by a writer instance. After the owner approved the exact public content for the allowed target, it published once. |
  | Install a valid custom workflow; reject an unbounded loop and a forbidden tool | PASS. The `custom` template installed: the workflow was published and validated against the registry's roles, and the MCP grant was enforced. A variant looping `approve → summarize` with no budget and no human answer was refused with `unbounded_loop`. A variant whose step uses `forge.pr.review` was refused with `tool_not_allowed`. Neither was listed. |
  | All local examples run with fake inference | PASS. Every model answer is scripted; nothing reaches a provider. |
  | Actual model smoke when authorized | PENDING. Not authorized in this session. |

- **Limitations:**
  - **The generic workflows are not executed by an engine here.** The gate drives each step's check in the order its workflow definition routes, and asserts those routes, rather than having an engine interpret the definition.
  - **Packs have no web UI** (from P10-05).
  - **External channels are not live.** The external publishing channel is an in-memory fixture, and the URL data reader is injected. Live verification is pending for both.
- **Next ID:** P11-01 (M11 — Harness2 evaluation and learning).
