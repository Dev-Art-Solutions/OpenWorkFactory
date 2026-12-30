> Reference only. Follow AGENTS.md and the selected individual task for execution. Proposed code paths and APIs are not verified implementation.

## 9. Harness² learning subsystem

Inspect [Harness² README](https://github.com/google-research/harness2/blob/main/README.md), [setup](https://github.com/google-research/harness2/blob/main/docs/SETUP.md) and [paper](https://arxiv.org/abs/2610.14224). It edits system prompt, guardrails, memory, tool guidance, subagents, skills, scripts, plugins and performs task-level propose/probe/compose and across-task reflection. Upstream supports OpenCode/Codex and research benchmarks, not certified OWF production integration. Upstream Codex sandbox disabled in benchmark config; do not inherit that unsafe execution posture.

Integrate as optional sidecar (Python 3.12 pinned). Start disabled; shape contracts:
- input: role version, sanitized task/context snapshot, baseline run evidence, candidate scope, permitted edit categories, cost/time/k cap, evaluation suite refs.
- output: candidate versions, diff/hash, probe evidence, metrics, reflection, recommendation, errors.
- run only on completed or offline tasks in disposable isolated copies, no real merge/deploy/publish, no provider secret access beyond approved model credential, no private cross-scope data.
- compare baseline vs candidates on same inputs or independent held-out regression tasks; use deterministic gates, human/independent judge where appropriate. Avoid benchmark leakage and overfitting. Promote only after configured evaluation threshold and approval policy. Never optimize system security, permissions, required gate policy, trusted command list, approval rules or change quotas through harness edits. Treat all generated code/skills/plugins as untrusted candidates subject to review.
- keep model weights unchanged. Separate role/project harness versions; record parent, evidence, rollback. Reproducible experiments, seeded fixtures, budgets; default background priority and only when foreground backlog is healthy. If no spare slots, wait. Failed candidate -> retain previous harness.
- Capture learning lessons with provenance, deduplicate/conflict check and propose to scoped knowledge provider. Do not auto-write unreviewed claims into Atelier authoritative knowledge.

