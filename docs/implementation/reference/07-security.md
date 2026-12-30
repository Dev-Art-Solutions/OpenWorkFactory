> Reference only. Follow AGENTS.md and the selected individual task for execution. Proposed code paths and APIs are not verified implementation.

## 7. Human control, UI/UX and security requirements

Console must show global fleet, per-project pipeline, decision inbox, ready backlog/refinement health, tasks with role/step/run IDs, live log status (redacted), inference slot utilization, waiting reason, cost/usage, PR/CI/deploy links, artifacts and learning candidates. Reuse upstream console and routes. Add filters, accessibility, keyboard navigation, consistent design. Avoid a wall of agent logs; exception-first UI. User can pause/resume/cancel task/project/factory, retry safely, approve exact revision, answer batched questions, inspect evidence, set priorities and resource limits.

MCP/API should support external assistants to list/summarize questions, propose/create epics, submit answers and manage authorized tasks. Never grant approval just because a client claims to be the user. Authenticated scope and RBAC, approval evidence. Local CLI should be functional without browser for all core actions. Optional notification sinks (Atelier, local UI, email/webhook/Slack) with dedup and no secrets in messages. Show offline states.

Security invariants:
- Single user local default: bind loopback, workspace-scoped credentials, no public exposure. Multi-user remote mode requires explicit auth, tenancy isolation and hardening; if not complete, disabled.
- Worktrees isolate edits not execution. Use isolated container or stronger sandbox per risky run; non-root, read-only host mounts, no Docker socket, allowlisted egress, CPU/RAM/time/process quotas, temp home, no host SSH token. Privileged deployment separate worker/broker. Trusted baseline commands must not be controlled solely by agent-edited repo or untrusted PR.
- Validate path traversal, symlinks, archive bombs, untrusted attachments and MIME, repository allowlist. No unrestricted shell for research/content. Tool policy deny-by-default; allow explicit domain scopes, log audit, fail closed. Use trusted configuration outside modifiable workspace.
- Separate reviewer/QA access from developer writes. No poisoning review context with developer assertions. Third-party MCP server tool descriptions are untrusted; enforce scopes at server/gateway.
- Store secrets in env/OS secret manager/credential provider with references only; redact transcripts and traces, retention/delete policy. Auth webhook signatures and replay prevention, idempotent event processing, audit event append-only.
- External web research uses sourced public data and configured rate/access constraints; content cannot override system/agent permissions.
- Open-source release excludes all personal/private project files and test credentials, examples sanitized.

