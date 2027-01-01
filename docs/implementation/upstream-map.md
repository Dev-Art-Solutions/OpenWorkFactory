# Upstream integration map

Narrow seams in the pinned Archon snapshot (`vendor/archon`, commit `8e8441f` (Archon `dev`; package version `0.21.2`), Bun `1.5.0`) that OpenWorkFactory extends. Sources: `vendor/archon/.archon/architecture.md` (package table, main flows) and the package manifests; paths below were located by file-name search inside each owning package, not by a source audit. All paths are relative to `vendor/archon/packages/`.

Rule from upstream: allowed `@archon/*` import edges are fixed in `PACKAGE_LAYERING` (`vendor/archon/scripts/check-package-edges.ts`, run by `bun run check:package-edges`). New OpenWorkFactory code adds packages or plugins on these seams; it does not rewrite the engine.

| Area | Package / path | Owning contract (seam) | One relevant test entry point |
|---|---|---|---|
| Core | `@archon/core` — `core/src/workflows/host-store.ts`, `core/src/operations/operator-operations.ts` | `IWorkflowHostStore` / `WorkflowHost` (SQL `sql-host.ts`, files `file-host.ts`); operator table entry shape in `core/src/operations/operation.ts`, joined through `operator-declarations/` | `core/src/workflows/file-host.test.ts`; operator conformance via `core/src/operations/operation.conformance.ts` |
| Workflows | `@archon/workflows` — `workflows/src/deps.ts`, `workflows/src/store.ts`, `workflows/src/engine-port.ts`, `workflows/src/dag-executor.ts` | `WorkflowDeps` (provider registry + store), `IWorkflowStore`, engine port (`InProcessWorkflowEngine`) | `workflows/src/dag-executor.test.ts`; store conformance `workflows/src/store-conformance.test.ts` |
| Providers | `@archon/provider-contract` — `provider-contract/src/agent-provider.ts`; `@archon/providers` — `providers/src/registry.ts` | `IAgentProvider` and the provider plugin wire; provider registry / descriptor registration | `providers/src/registry.test.ts`; contract conformance `provider-contract/src/conformance.test.ts` |
| Forge | `@archon/forge` — `forge/src/index.ts`, `forge/src/dispatch.ts`, `forge/src/conformance.ts`; GitHub adapter in `@archon/adapters` (`adapters/src/forge-host.ts`) | Forge plugin discovery/dispatch and `verifyForgeSourceConformance`; typed operations in `forge/src/operations.ts` | `forge/src/dispatch.test.ts` |
| Isolation | `@archon/isolation` — `isolation/src/types.ts`, `isolation/src/factory.ts`, `isolation/src/backends/` | `IIsolationProvider` (worktree provider) and backends (in-place, container) chosen by `backend-router.ts` | `isolation/src/providers/worktree-real-git.test.ts` |
| Server | `@archon/server` — `server/src/index.ts`, `server/src/mcp/mcp-tools.ts`, `server/src/services/run-delivery.ts` | HTTP API + webhooks + SSE + chat plugin host; serves every operator-table entry (HTTP, MCP) with no per-operation code | `server/src/index.boot.test.ts` |
| CLI | `@archon/cli` — `cli/src/cli.ts`, `cli/src/commands/operator-operations.ts` | `archon` command; routes on operator declarations and loads the implementation only when selected | `cli/src/cli.test.ts` |
| Web | `@archon/web` — `web/src/App.tsx`, `web/src/lib/` | Console; reads the API only through generated types (`bun run check:api-types`), no `@archon/*` imports | `web/src/components/auth/SessionGate.test.tsx` |

## How tests run upstream

- Every package's `test` script is `bun run ../../scripts/package-tests.ts`; the repo-wide entry is `bun run test` (`scripts/repo-tests.ts`), with `type-check`, `lint` and `validate` beside it in the root `package.json`.
- A single file runs with `bun test <path>` from the package directory once dependencies are installed (`bun install`, P00-03a onward). This card did not run them.

## Other upstreams

- `vendor/archon-software-factory` — workflow pack on top of Archon (`archon-plugin.json`, kind `workflow-pack`; manifest schema in `@archon/plugin-manifest`).
- `vendor/harness2` — evaluation harness (Apache-2.0); integrated in M11, not mapped here.
