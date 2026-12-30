> Reference only. Follow AGENTS.md and the selected individual task for execution. Proposed code paths and APIs are not verified implementation.

## 8. Quality gates and evidence

Gate result enum PASS, FAIL, BLOCKED, SKIPPED_BY_POLICY, NOT_RUN. Only PASS (or explicitly authorized non-applicable skip) satisfies required gate. Evidence includes exact commit/artifact digest, trusted executor/version, policy version, command, status/exit code, timestamps, output hash and artifact link. No approval inferred from natural language alone. Any stale SHA/policy invalidates affected gates.

Default gates:
- G0 ready: approved scope, acceptance and dependencies.
- G1 workspace: expected base SHA, no unexpected modifications.
- G2 build/lint/unit as project policy; real exit codes.
- G3 independent review: no unresolved blocking findings.
- G4 QA/regression: required test commands and evidence.
- G5 design/accessibility when relevant.
- G6 documentation alignment and manifest.
- G7 CI trusted source + required status checks.
- G8 human exact revision approval.
- G9 merge policy + exact current SHA.
- G10 deployment policy, preflight, artifact digest and environment.
- G11 post-deploy verification and release report.
For research/content use source integrity, citation validation, acceptance, editorial verification, artifact integrity and human approval gates. Reject missing required gates. Do not treat quantity of generated code/tokens as success.

