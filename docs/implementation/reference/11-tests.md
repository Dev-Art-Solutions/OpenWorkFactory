> Reference only. Follow AGENTS.md and the selected individual task for execution. Proposed code paths and APIs are not verified implementation.

## 11. Test matrix (minimum, must remain automated)

| ID | Scenario | Expected invariant |
|---|---|---|
| T01 | two workers claim same Ready ticket | exactly one active owner and fencing token |
| T02 | restart after claim and during external side effect | resume/reconcile; no duplicate PR/deployment |
| T03 | lease expires while stale worker completes | reject stale external mutation |
| T04 | 5 projects, 20 agents, 2 model slots | at most 2 in-flight, fair eventual progress |
| T05 | 10 PO questions waiting | unrelated work progresses, no inference reserved |
| T06 | huge refinement backlog | implementation still receives service; backlog limits |
| T07 | task depends on unfinished task | not eligible |
| T08 | epic repeated webhook | same child IDs, no duplicates |
| T09 | model lacks capability or privacy fails | no unauthorized fallback |
| T10 | provider 429/Retry-After + cancellation | bounded retry, no busy loop, no leaked permit |
| T11 | local model fails low-risk task | bounded escalation within policy |
| T12 | cross-tenant task/knowledge/artifact access | denied, audit event |
| T13 | stale source revision | conflict surfaced/reconciled, no silent overwrite |
| T14 | project task tries prompt injection | tool policy holds |
| T15 | reviewer writes source or merges | denied |
| T16 | failed build with agent declaring success | objective gate fails |
| T17 | QA finds bug after review | developer -> fresh review -> QA again |
| T18 | new commit after green checks/approval | invalidate stale evidence |
| T19 | UI design inconsistency | design gate fails/applicable issue |
| T20 | docs refer to nonexistent button | documentation gate fails |
| T21 | CI pending/red | merge blocked |
| T22 | approval wrong SHA or unrelated user | merge denied |
| T23 | duplicate signed webhook vs forged webhook | dedup genuine, reject forged |
| T24 | deployment lost response | query status before retry |
| T25 | production health check fails | incident, not Done, rollback policy |
| T26 | research report without substantiation | evidence gate fails |
| T27 | non-code task with no Git repo | deliver local artifact |
| T28 | learning candidate edits guardrail | denied and not promoted |
| T29 | poor harness candidate | original remains active |
| T30 | path traversal/secret exposure | deny and redact |
| T31 | standalone local with cloud disabled | completes authorized fixture workflows |
| T32 | two Spec Kit feature directories | correct tasks/artifacts, no cross-over |
| T33 | user request cancels running work | no later unauthorized mutation |
| T34 | edits after approval | explicit new approval for changed deliverable |
| T35 | project paused, other projects enabled | other projects progress |
| T36 | provider outage midstream | error/recovery, no slot leak and no false success |
| T37 | sandbox tries host credential access | denied; redacted audit |
| T38 | role knowledge outdated | use current approved version or block |
| T39 | task provider without external claim | exclusive configured mode, limitation visible |
| T40 | multi-domain custom workflow schema invalid | reject prior to dispatch |

Every test should have a deterministic fake path in CI. Live integration tests are tagged, opt-in and run only against user-authorized test scope. Do not mock a live test and present it as live. Include exact command and outcome.

