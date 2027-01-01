# Standalone local operation

OpenWorkFactory runs on one machine with no Atelier, no GitHub account and no network. The OWF home holds everything: a SQLite database (`archon.db`), artifacts (`artifacts/`), knowledge (`knowledge/`) and the workspace record. It is `~/.owf` by default; set `OWF_HOME` to use another folder.

This guide covers what milestone M02 delivers: local tasks, questions, knowledge, delivery and Spec Kit files. Agent runs and model inference come in later milestones.

## Install

You need Git, [Bun](https://bun.sh) 1.5.0 and bash (Git Bash on Windows).

```bash
git clone https://github.com/Dev-Art-Solutions/OpenWorkFactory.git
cd OpenWorkFactory
bash scripts/verify-upstreams.sh     # pinned sources match upstreams.lock.json
bash scripts/bootstrap-archon.sh     # frozen-lockfile install; the last step that needs the network
```

After this, every command below works offline.

## A first workspace

```bash
bash scripts/owf init --name my-work
bash scripts/owf project create --name app --kind code --source-ref git:/path/to/repo
bash scripts/owf project create --name handbook --kind content
```

Each OWF home has one workspace. Projects are either `code` (engineering) or `content`.

## Tasks

Write tasks in YAML or Markdown, then import them:

```yaml
# backlog.yaml
tasks:
  - id: APP-1
    title: Greet the whole world
    status: ready
    criteria: [greeting.txt says hello world]
  - id: APP-2
    title: Translate the greeting
    depends_on: [APP-1]
```

```markdown
<!-- backlog.md -->
## HB-1: Write the onboarding page
status: ready

- [ ] explains the first day
```

```bash
bash scripts/owf import backlog.yaml --project app
bash scripts/owf task list --project app
```

Import rules:

- The id is stable. Importing the same file again creates nothing.
- A changed task is updated until work on it has started; after that it is reported as skipped.
- A file with a problem is refused before anything is written.

You can also create tasks directly with `owf task create`, and group them with `owf epic create` and `owf epic add`.

## Questions and answers

A task that is being worked on can ask a question:

```bash
bash scripts/owf task claim APP-1 --owner me
bash scripts/owf decision request APP-1 --question "Exclamation mark?" --option yes=Yes --option no=No
bash scripts/owf decision list --status open
bash scripts/owf decision answer <decision-id> --answer no --version 1 --by owner
```

An answer names the decision version it answers, so an answer to a question that changed since is refused.

## Delivering work

Attach the result to the task, look at the manifest, approve its digest, then deliver:

```bash
bash scripts/owf task attach APP-1 greet.patch
bash scripts/owf delivery manifest APP-1            # prints "digest <sha256>"
bash scripts/owf delivery approve APP-1 --digest <sha256> --by owner
bash scripts/owf delivery deliver APP-1 --digest <sha256> --target "branch:/path/to/repo#owf/app-1"
bash scripts/owf notifications
```

There are three kinds of target:

- `folder:<dir>` copies the files and `manifest.json`.
- `patch:<file>` writes the patch to a file.
- `branch:<repo>#<name>` creates a local branch with the patch applied to HEAD. The working tree, HEAD and the current branch stay as they are, and nothing is pushed. A repository with no remote works.

An approval covers exactly one digest. If anything changes after approval, the delivery is refused (`stale_approval`) until someone approves the new digest.

On Windows, give native paths inside targets, for example `folder:C:/work/out`. Git Bash does not convert a path that follows a prefix such as `folder:`.

## Knowledge

Put Markdown files with front matter, or JSON files, under `<OWF home>/knowledge`:

```markdown
---
id: K-PAY
scope: project:app        # or: workspace
category: architecture
version: 2
status: approved
---
# Payments
Card payments go through the provider SDK.
```

```bash
bash scripts/owf knowledge search "payment retries" --project app
bash scripts/owf knowledge propose --project app --category lessons --title "..." --body "..." --author developer
bash scripts/owf knowledge approve <id> --version 1 --by owner --project app
bash scripts/owf knowledge policies --project app
```

- Search returns approved knowledge only, unless you pass `--all`.
- A proposal stays out of search until someone other than its author approves it.
- An approval binds to the exact content. Editing the document afterwards needs a new approval.
- Files under `policies/`, and files with `mandatory: true`, are policies. They are read in full. If one cannot be read or has expired, `knowledge policies` refuses to answer rather than leave it out.

## Spec Kit features

The pinned Spec Kit CLI is optional for these commands, because they read and write the feature files directly:

```bash
bash scripts/owf speckit status                      # is the pinned `specify` installed? Never installs it
bash scripts/owf speckit init --worktree . --feature specs/001-albums --title Albums --summary "Group photos"
bash scripts/owf speckit discover --worktree . --feature specs/001-albums
bash scripts/owf speckit import --worktree . --feature specs/001-albums --project app
bash scripts/owf speckit check T001 --worktree . --feature specs/001-albums --revision <revision>
bash scripts/owf speckit sync --worktree . --feature specs/001-albums --project app --revision <revision>
```

- `init` creates only missing files. The spec starts as a draft, and only a spec whose status is `Approved` is imported.
- `discover` prints the `revision` of `tasks.md`. Writes (`check`, `sync`) take that revision, and if the file changed since, for example through a hand edit, they are refused (`version_conflict`).
- Tasks already checked in `tasks.md` are not imported as done.

To install the pinned CLI, see [integrations/spec-kit](../../integrations/spec-kit/README.md).

## Scheduling work

The scheduler starts READY tasks through a fair queue. Higher priority goes first, and a task that has waited long enough is treated as top priority. Projects share the run slots by their weight. Each task must know which workflow it runs, so map each project profile once:

```bash
bash scripts/owf scheduler map --profile engineering --workflow build@1
bash scripts/owf project limits web --max-active 2 --weight 1
bash scripts/owf scheduler dispatch --slots 2          # start what admission allows
bash scripts/owf scheduler refine --max-refining 1     # move unrefined tasks to REFINING
bash scripts/owf scheduler reconcile                   # timeouts, lost leases, retries
bash scripts/owf scheduler status
```

Each `dispatch` line names the task it started, or why a task could not start (a full project or repository slot, or a missing workflow).

Operator controls on a project:

- `pause` starts nothing new.
- `drain` starts nothing new and records `drained` once the running work is done.
- `stop` parks running work at its last checkpoint and cuts the workers off.
- `resume` makes the project active again and continues parked work from its checkpoint.

```bash
bash scripts/owf scheduler drain --project web --reason "release freeze"
bash scripts/owf scheduler stop --project web
bash scripts/owf scheduler resume --project web
bash scripts/owf task cancel APP-2 --reason obsolete --policy policy://cancel/v1
bash scripts/owf task retry APP-3
bash scripts/owf task priority APP-4 --priority p0
```

The same question asked by several tasks of one project appears once in the inbox. Answering it resumes exactly the runs that asked it. You answer as the local OS user, and the agent that asked a question cannot answer it.

```bash
bash scripts/owf inbox list
bash scripts/owf inbox answer <group-id> --answer stripe --revision 1
```

## Checking offline operation

`bash scripts/tests/owf-m02-gate.test.sh` runs all of the above end to end. Each command is a separate process, every proxy points at a closed port, and no credentials are set. CI runs the same script inside a Linux network namespace that has no network at all.

## Not yet available

(PostgreSQL is now supported: set `DATABASE_URL`, or use the Compose `postgres` profile; see [Quickstart](quickstart.md).)

- Agent runs, gates and model inference: these come in later milestones.
- Identities: `--by` and `--owner` are free text until access control arrives. The inbox and the scheduler controls record the local OS user.
- Running the scheduler as a service: `dispatch`, `refine` and `reconcile` are commands for now, and you run them yourself (or from cron).
