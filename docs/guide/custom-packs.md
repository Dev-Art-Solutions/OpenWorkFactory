# Custom packs

A pack bundles versioned definitions that travel together:

- skills, policies and roles;
- generic workflows (research, content, data or your own);
- the MCP tools of outside servers that the pack's roles may call.

You import a pack into a workspace, export it again, and start from a template. Everything here works locally with `bash scripts/owf workpack`, with no network and no accounts. (`archon pack` is a different command: it manages Archon's own workflow packs.)

## Starter templates

```bash
bash scripts/owf workpack templates
bash scripts/owf workpack template custom --out my-pack.json
```

| Template | What it holds |
| --- | --- |
| `research-report` | Research → independent fact check → analysis → writer → editor → user approval → cited report. Needs web access. |
| `content` | Content to a brief (writer, editor, fact checker, user approval). Also standalone documentation and standalone design guidance. |
| `data` | Authorized acquisition → validation → analysis → independent reproduction → user approval → dataset and report. |
| `custom` | A complete example: a custom `summarizer` role, a two-step workflow, and one MCP tool granted to that role. |

The templates use the default roles. `workpack import` publishes those first, and doing so again changes nothing.

## Import, export, list

```bash
bash scripts/owf workpack import my-pack.json                    # or .yaml / .yml
bash scripts/owf workpack import research.json --capability web  # the environment has web access
bash scripts/owf workpack list
bash scripts/owf workpack export custom-summaries --out exported.json
```

### What import checks

`workpack import` checks the whole pack before it writes anything. It refuses the pack when any of these is wrong:

- **A definition is invalid.** For example, a role names a tool the catalog does not have, or a read-only role is given a write tool.
- **A version is already published with other content.** Versions never change: publish a new version instead.
- **A workflow its roles cannot run.** This covers:
  - a step that uses a tool its role may not use;
  - a step that routes to an unknown step;
  - a step nothing reaches;
  - a loop with no budget and no human answer;
  - a capability the environment does not have.

  By default the environment has `delivery` and `notification`. Add others with `--capability`.
- **An MCP grant is unsafe.** It names a role that does not exist, gives a `write` tool to a read-only role, or grants the same tool twice.

A refusal names every problem it found. Nothing is published.

### Order of publishing

When the checks pass, import publishes in this order:

1. policies;
2. skills;
3. roles (the role registry checks each role against the skills and policies it names);
4. workflows;
5. the pack itself.

A pack shows in `workpack list` only when everything in it is published. Importing the same pack again changes nothing. If an import stops part-way, importing again completes it.

## Scoped MCP tools

A role's own tools come only from the built-in catalog. An MCP tool from an outside server reaches a role only through a pack grant:

```json
{
  "id": "mcp.docs.search",
  "server": "docs",
  "tool": "search",
  "effect": "read",
  "description": "Search the documentation server.",
  "grantedTo": [{ "id": "summarizer", "version": 1 }]
}
```

- **One tool, named versions.** A grant covers one tool of one server, and only for the role versions it names.
- **The latest pack decides.** The latest imported version of each pack is what grants. A new pack version without the grant withdraws it.
- **Effects.** `effect` is `read`, `report` or `write`. Nothing can grant `exec`, and a read-only role cannot be granted `write`.
- **Untrusted descriptions.** The description comes from the outside server. It is shown to people, never used to decide what the tool may do.

To see what a role may call:

```bash
bash scripts/owf workpack tools --role summarizer --version 1
```

At run time, `packRegistry(...).assertMcpToolAllowed(role, version, tool)` refuses any tool that is not granted (`policy_denied`). The code is in [packs.ts](../../vendor/archon/packages/factory-control/src/packs.ts).

## Optional: driving OWF from an agent runtime such as EvoMesh

OWF does not depend on EvoMesh, and EvoMesh does not need OWF. An agent runtime that can run a command and read JSON can use the factory through the CLI:

- **Every command takes `--json`.** It prints one JSON document on stdout.
- **Exit codes are stable.** `0` means it worked, `1` means the domain refused (a typed error on stderr, such as `owf: policy_denied: …`), and `2` means a usage error.
- **The CLI runs as the local OS user who owns the OWF home.** Approvals that need a person, such as delivery, publishing and deployment, stay human. A runtime should ask its user, not answer them itself.

A typical loop for such a consumer:

```bash
bash scripts/owf workpack import my-pack.json --json
bash scripts/owf task create --project handbook --title "Summarize the release notes" --type content --ready --json
bash scripts/owf inbox list --json             # questions waiting for a person
bash scripts/owf delivery manifest <externalId> --json
```

How EvoMesh itself would call these (as a tool, or from an agent's shell) is EvoMesh's own configuration. That integration has not been verified live from this repository.
