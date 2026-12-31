# Harness2 sidecar: pinned environment and integration seams

Harness2 is an optional learning sidecar. It proposes changes to a role's harness
(system prompt, guardrails, memory, tool guidance, subagents, skills, scripts,
plugins), tests them on probes, combines the winners and records lessons. OWF
does not enable it by default. This page describes the pinned source, how to
build its environment, and where OWF connects to it. The wire protocol is
P11-02; evaluation, promotion and lessons are later M11 cards.

## Pinned source

| | |
| --- | --- |
| Upstream | google-research/harness2, Apache-2.0 |
| Commit | `6868817518876de8fd170c6a8354daca273b6191` |
| Tree in `vendor/harness2` | `7b3fa0c8bff24010828b10a124ad66f3f9bb95ac` (pristine, unpatched) |
| Python | `>=3.12,<3.14` upstream; OWF pins **3.12** (3.12.14 on the host) |
| Core dependencies | none. Extras `render` (openpyxl, python-pptx) and `bridge` (litellm, fastapi, google-auth) are **not** installed |

## Build the environment

```bash
bash scripts/harness2-env.sh --uv /path/to/uv            # temp home, smoke import
bash scripts/harness2-env.sh --uv /path/to/uv --demo-docker
```

What the script does:

- checks that `HEAD:vendor/harness2` matches the tree recorded in
  `upstreams.lock.json`;
- exports that tree with `git archive`, so untracked files never enter the build;
- installs CPython with uv into `<home>/py`, without a PATH shim
  (`--no-bin`) and without a Windows registry entry (`--no-registry`);
- creates a venv and installs harness2 with no extras;
- imports the ten modules listed under "Seams".

`<home>` must not contain spaces. Upstream supports Linux only: the scheduler
imports `fcntl`, so the demo fails on a Windows host. `--demo-docker` runs the
upstream deterministic demo in `python:3.12-slim`, pinned by digest, with
`--network none`, a read-only root and the source mounted read-only. The demo
needs no credentials and makes no model calls. The script removes the image
afterwards if it pulled it.

`scripts/tests/harness2-env.test.sh` checks the arguments and the pin without
downloading anything. The full build runs only when `OWF_TEST_UV` names a uv
binary; otherwise it prints SKIP.

## Seams

Harness2 describes its method as Propose–Probe–Compose, with recursion at the task
level and at the harnessing level. These are the components OWF connects to,
with paths under `vendor/harness2/harness2/`:

| Component | Upstream code | What it is | OWF side |
| --- | --- | --- | --- |
| Executor | `substrate/base.py` `Substrate` (`surface`, `materialise`, `execute`, `read_trajectory`, `preflight`), plus `opencode.py` and `codex.py`; `core/spec.py` `BenchmarkAdapter.execute` | Runs one rollout of a harness on a task and returns a run directory. | An OWF adapter whose `execute` replays a **completed or offline** task in a disposable isolated copy (factory-isolation worktree). It has no forge, deploy or publish tools. The upstream Codex config disables its sandbox; OWF must not inherit that. |
| Harness | `core/tree.py` `SurfaceSpec`, `read_tree`, `write_tree`, `validate`, `diff_summary` (the c1..c8 tree) | The editable surface: always-on prompt files, skills, subagents, plugins and hooks. | Maps to a role version (`roles.ts` `roleRegistry`: skill, policy and role versions). The policy layer (`owf-baseline`, approvals, gates, the trusted command list, quotas) is **outside** the editable surface. |
| Editor (proposer) | `core/proposer.py` `Proposer.call(mission, context_dir, label, harvest=...)`; prompts in `core/prompts.py` `propose` | An agentic session that edits a copy of the harness tree inside a context workspace. The edited tree comes back through `harvest`. | A model slot from factory-inference. The sidecar gets only the approved model credential. `Proposer.env` scrubs the environment and adds Vertex values upstream; OWF replaces this with its own slot. |
| Probes | `core/recursion.py` `run_parallel` (k general + k domain candidates), `run_sequential`; `Stage` | Run each candidate on the same task to collect evidence. | They count against the sidecar's k, cost and time cap (`core/ledger.py` `Ledger`: R = 4k rollouts, P = 3k improvement stages, `BudgetError`). |
| Composer | `core/recursion.py` composition rounds; prompts `aggregate`, `compose_round` | Combines the evidence-backed edits into the final candidate harnesses. | Its output becomes candidate role versions with a diff and hash, never an active version. |
| Selection | `core/selection.py` `run_selection`, `selection_pool`, `order_graded_first` | Chooses one anonymised final output from the pool. | OWF compares the baseline and the candidates on the same inputs or on held-out tasks, using deterministic gates and an independent judge (a later card). |
| Experience reflector | `core/selection.py` `reflect_adoption`; prompt `experience` | After adoption, learns from the edits, decisions, trajectories and deliverables. | Output: reflection and lessons with provenance. |
| Lessons library | `core/library.py` `Library.add(task_id, harness, why, experience)`, `INDEX.md`, `root_for` | The domain's experience library: adopted harnesses with the reasons they were adopted. | OWF writes lessons only as **proposals** to the scoped knowledge provider, after deduplication and conflict checks. They never go straight into Atelier's authoritative knowledge. |
| Evidence isolation | `core/context.py` `ContextTree`, `build`, `assert_no_leak_paths`, `assert_no_grader_verdicts` | The only way evidence reaches a model, with checks against leaks and grader verdicts. | OWF keeps these checks and adds tenant and scope sanitisation before the snapshot leaves OWF. |
| Driver | `core/schedule.py` `run_task`, `run_domain`, `run_sweep`; `core/runmark.py` | One task, one domain, a sweep, made resumable by fingerprints. | OWF calls the sidecar one task at a time from its own scheduler (next section). It does not use upstream sweeps. |

## Scheduler integration seam

`factory-control/src/queue.ts` `dispatch` admits queued tasks into model slots
using `runAdmission`, priorities `p0`–`p3`, aging and per-project fair share. A
harness experiment will be a background task:

- It is enqueued at `p3` and only when the foreground backlog is healthy.
- It takes a normal model slot through admission, so a full slot means it waits
  and never pre-empts foreground work.
- It receives a context snapshot like any other run (`contextSnapshot`).

The sidecar is a separate process behind the P11-02 protocol, and it is off
unless the workspace enables it.

## Protocol (P11-02)

The contract is in `factory-contracts/src/harness.ts` and the client in
`factory-adapters/src/harness-sidecar.ts`. A sidecar implements three loopback
endpoints:

| Endpoint | Body | Answer |
| --- | --- | --- |
| `GET /v1/health` | none | `{"protocolVersion": 1}` |
| `POST /v1/experiments` | `harnessManifestSchema` | `harnessResultSchema`, or `{"error": {"code", "message"}}` with a non-200 status |
| `POST /v1/experiments/<id>/cancel` | none | any signed 200 |

Authentication uses a shared secret of at least 32 characters, in both
directions. Each request carries `x-owf-nonce`, `x-owf-timestamp` and
`x-owf-signature`, where the signature is
`hex(HMAC-SHA256(secret, METHOD\nPATH\nnonce\ntimestamp\nbody))`. Each answer
carries `x-owf-signature = hex(HMAC-SHA256(secret, response\nnonce\nstatus\nbody))`.

The client refuses:

- an endpoint that is not loopback `http://host:port`;
- an unsigned answer, an answer signed with another key, or an answer bound to an
  old nonce.

Error codes (`HARNESS_ERROR_CODES`, each mapped to a FactoryError code):

| Code | When |
| --- | --- |
| `disabled` | The sidecar is not enabled (the default) |
| `unauthorized` | Authentication failed in either direction |
| `timeout` | `caps.timeoutMs` passed; retryable; the client also calls cancel |
| `cancelled` | The caller's signal aborted; the client also calls cancel |
| `malformed_result` | The answer is not JSON, fails the schema, has the wrong experiment, names an unknown candidate or has an invalid recommendation |
| `version_unsupported` | The sidecar speaks another protocol version |
| `scope_violation` | A candidate uses an edit category the manifest did not permit, or has a parent that is not the manifest's role version |
| `budget_exceeded` | Over the manifest's cost cap, or over 4k rollouts |
| `unavailable` | The sidecar cannot be reached, or answers with a 5xx; retryable |
| `sidecar_failed` | Any other failure |

Contract summary:

- **Input:** role version; a sanitised task and context snapshot; baseline run
  evidence; candidate scope and the permitted edit categories; caps for cost,
  time and k; references to the evaluation suite.
- **Output:** candidate versions with diff and hash; probe evidence; metrics;
  reflection; a recommendation; typed errors.

## Not allowed

- Harness edits never optimise security, permissions, required gates, approval
  rules, the trusted command list or change quotas.
- No real merge, deploy or publish from a harness run. No private data across
  scopes.
- Generated code, skills and plugins are untrusted candidates and need review.
- Model weights stay unchanged. A failed candidate leaves the previous harness in
  place.
- Upstream says executor network access is unrestricted. OWF runs must restrict
  it; carried limitation: network isolation for QA and harness runs is not yet
  implemented.
