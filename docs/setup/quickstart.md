# Quickstart: install, demo, doctor, Compose

This guide gets OpenWorkFactory running on one machine. Nothing here needs an API key or an account.

The three ways to run it:

| Way | Database | Needs |
| --- | --- | --- |
| [Pinned local install](#pinned-local-install) | SQLite in the OWF home | Git, Bun 1.4.5, bash |
| [Compose, default](#docker-compose) | SQLite in a Docker volume | Docker with Compose v2.20+ |
| [Compose, `postgres` profile](#postgresql-profile) | PostgreSQL 17 in a container | Docker, a password you choose |

## Pinned local install

```bash
git clone https://github.com/Dev-Art-Solutions/OpenWorkFactory.git
cd OpenWorkFactory
bash scripts/install.sh
```

`install.sh` does these steps in order, and stops at the first failure:

1. Checks that `git` is present and that Bun is exactly the version pinned in `vendor/archon/package.json`. Any other version is refused before anything is installed.
2. Checks every vendored source tree against `upstreams.lock.json` (`scripts/verify-upstreams.sh`).
3. Installs the dependencies from the committed lockfile and fails if the lockfile would change (`scripts/bootstrap-archon.sh`).
4. Runs `owf doctor`.

It makes the OWF home (`~/.owf`, or `OWF_HOME`) if it is missing, and installs nothing else.

Options:

- `--with-spec-kit` also installs the Spec Kit CLI at its pinned commit. This needs [uv](https://docs.astral.sh/uv/).
- `--skip-doctor` skips step 4.

On Windows, run it from Git Bash.

## The demo

```bash
bash scripts/owf-demo.sh            # add --keep to keep the demo home afterwards
```

The demo makes its own temporary home, so it never touches `~/.owf` or `OWF_HOME`. No model is called, and credential variables are unset before it starts. It walks through:

1. A workspace and a project.
2. A backlog import where `DEMO-2` depends on `DEMO-1`, then the operations board.
3. Claiming `DEMO-1` and attaching a page. `DEMO-2` now shows a dependency blocker.
4. The evidence view, where `deliver` is disabled with "no approval yet".
5. Approving the exact artifact digest and delivering to a folder.
6. Changing the page after approval. The approval turns `stale`, `deliver` is disabled again, and delivering with the old digest is refused.
7. `owf doctor`.

`bash scripts/tests/owf-install.test.sh` runs the demo and checks each of these steps.

## Doctor

```bash
bash scripts/owf doctor             # --json for the full report
```

The doctor reports what each probe actually found, and assumes nothing. It installs, starts and changes nothing, and it never sends a credential.

It exits 0 when every required check passes and 1 when one fails.

| Check | Required | How it is probed | When it fails |
| --- | --- | --- | --- |
| `runtime` | yes | the running Bun version against the pin | install the pinned Bun |
| `home` | yes | writes and removes a file in the OWF home | set `OWF_HOME` to a folder you can write |
| `database` | yes | reads `owf_schema_steps`, and on SQLite runs `pragma_quick_check` | every schema step must be applied; restore a backup if the integrity check fails |
| `git` | no | `git --version` | delivery to a repository and worktrees need git; folder delivery works without it |
| `ollama` | no | `GET <OWF_OLLAMA_URL>/api/tags` (default `http://127.0.0.1:11434`) and counts the models | start Ollama or set `OWF_OLLAMA_URL` |
| `inferhub` | no | `GET <OWF_INFERHUB_URL>/v1/models`, only when the variable is set; 401 or 403 counts as reachable and needing a key | set `OWF_INFERHUB_URL` |
| `spec-kit` | no | `specify --version` against `integrations/spec-kit/spec-kit.lock.json` | install it (see Spec Kit below); discover and import still work without it |
| `docker` | no | `docker version` (whether the engine answers) | Compose and container QA need Docker |
| `harness2` | no | the platform | the pinned Harness2 imports `fcntl`, so it runs on Linux, in WSL or in a container only |
| `plugins` | yes, when a plugin is installed | lists the receipts under `<OWF home>/plugins/installed` | every installed Archon plugin must be listed in `OWF_APPROVED_PLUGINS` (comma-separated ids), or removed; see [Isolation and supply chain](../security/isolation-and-supply-chain.md) |

Archon's own `doctor` (providers, assistant login, Archon config) is still there: `bash scripts/owf archon doctor`.

## Docker Compose

```bash
docker compose up -d --build                  # build from vendor/archon, start on SQLite
bash scripts/owf-compose doctor               # run owf commands inside the container
bash scripts/owf-compose init --name my-work
docker compose down                           # stop; the owf_data volume keeps the data
```

How the Compose setup works:

- **The image** is built from the pinned Archon source in `vendor/archon`, with its own Dockerfile: Bun 1.4.5 and a frozen lockfile.
- **The server** listens on `http://127.0.0.1:3190`. The port is published on loopback only. Before anyone else can reach it, put a reverse proxy with authentication in front.
- **Data** lives in the `owf_data` volume, which is the OWF home inside the container.
- **`scripts/owf-compose`** runs a factory command as the image's `appuser`, so the files it writes stay writable by the server.
- **Ollama on the host** is reached as `http://host.docker.internal:11434` by default. Override it with `OWF_OLLAMA_URL`.

### PostgreSQL profile

Create a `.env` file beside `compose.yaml`. It is git-ignored; never commit it.

```bash
OWF_POSTGRES_PASSWORD=choose-a-password
OWF_DATABASE_URL=postgresql://owf:choose-a-password@postgres:5432/owf
```

Then start with the profile:

```bash
docker compose --profile postgres up -d --build
bash scripts/owf-compose doctor               # database: postgres; N schema steps applied
```

How the profile behaves:

- **The image** is PostgreSQL 17 (Alpine), pinned by digest.
- **No password, no database.** Without `OWF_POSTGRES_PASSWORD` the database container refuses to start. Without `OWF_DATABASE_URL` the app keeps using SQLite.
- **Artifacts** stay in the `owf_data` volume either way.
- **Outside Compose**, `DATABASE_URL` works the same: `scripts/owf` opens PostgreSQL when it is set.

How the factory store is verified on PostgreSQL:

- `vendor/archon/packages/factory-cli/src/postgres.integration.test.ts` applies every migration, runs them again as a no-op, then runs the local flow: tasks, a dependency, claim, attach, approval, delivery, a refused stale digest, board, evidence and doctor.
- The test runs when `OWF_TEST_DATABASE_URL` names a scratch server. It creates its own database there and drops it at the end.
- CI runs it against the same pinned image.

## Models

The factory works without a model: the demo and every local command above use none. Agent runs use an inference profile.

A profile describes an endpoint. It never contains a credential: `auth.secret` names one, as `env:NAME` or `secret://store/path`.

Endpoint rules:

- `https` always works.
- Plain `http` works for a loopback host, and for a private host only with `tls.allowPlaintextPrivate`.
- A `local-only` profile must point at a loopback or private host.

Profiles are checked by `parseProfile` in `@archon/factory-inference`. No `owf` command loads a profile file yet. Use the doctor to check that an endpoint answers.

### Ollama

Install [Ollama](https://ollama.com) and pull a model, then check it:

```bash
ollama pull qwen3:8b
bash scripts/owf doctor             # ollama: http://127.0.0.1:11434; 1 local model
```

```json
{
  "id": "local-ollama",
  "type": "ollama",
  "endpoint": "http://127.0.0.1:11434",
  "privacy": "local-only",
  "models": [{ "id": "qwen3:8b", "capabilities": ["streaming", "tool_calling", "structured_output"] }]
}
```

### InferHub

Point the doctor at a coordinator or a single node:

```bash
OWF_INFERHUB_URL=https://inferhub.example bash scripts/owf doctor
```

A key, if the hub needs one, is named in the profile and read from the environment at run time:

```json
{
  "id": "team-hub",
  "type": "inferhub-coordinator",
  "endpoint": "https://inferhub.example",
  "privacy": "trusted-private",
  "models": [{ "id": "qwen3:32b", "capabilities": ["streaming", "tool_calling"] }],
  "auth": { "secret": "env:INFERHUB_API_KEY" }
}
```

A single node uses `"type": "inferhub-node"`. A node on your LAN without TLS also needs `"tls": { "allowPlaintextPrivate": true }`.

## Spec Kit

Spec Kit is a pinned external CLI (`integrations/spec-kit/spec-kit.lock.json`). Install it with `bash scripts/install.sh --with-spec-kit`, or with the command in [integrations/spec-kit](../../integrations/spec-kit/README.md).

`owf speckit discover` and `owf speckit import` read the feature files directly, so they work without the CLI.

## Options

| Variable | Default | Used by |
| --- | --- | --- |
| `OWF_HOME` | `~/.owf` | `scripts/owf`: the OWF home (database, artifacts, knowledge). It may not be `~/.archon` |
| `OWF_HOST` / `OWF_PORT` | `127.0.0.1` / `3190` | `scripts/owf serve` |
| `DATABASE_URL` | unset (SQLite) | `scripts/owf`: PostgreSQL instead of the home's SQLite file |
| `OWF_OLLAMA_URL` | `http://127.0.0.1:11434` | doctor |
| `OWF_INFERHUB_URL` | unset | doctor |
| `OWF_POSTGRES_PASSWORD`, `OWF_DATABASE_URL` | unset | `compose.yaml`, `postgres` profile |
| `OWF_PORT` | `3190` | `compose.yaml`: the loopback port published on the host |
| `ARCHON_TELEMETRY_DISABLED` | `1` | telemetry stays off unless you set it otherwise |

## Upgrading

`bash scripts/owf version` shows the version you run. To move to a newer one, follow [Upgrading](../operations/upgrade.md): on SQLite, the first command after the upgrade backs up the database before it adds new schema steps; on PostgreSQL, you take the backup and confirm it.

## What this does not cover

- **Network isolation** for QA and harness runs is not available yet. The doctor does not claim it.
- **Profile files:** no `owf` command loads an inference profile file yet (see Models).
- **Switching databases:** there is no data migration between SQLite and PostgreSQL. The workspace record stays in the home, and the data stays in the old database. Start on the other database with a fresh home (or a fresh Compose volume).
- **Test coverage on PostgreSQL:** the factory packages' own test suites run on SQLite. PostgreSQL is covered by the migration and CLI-flow test above.
