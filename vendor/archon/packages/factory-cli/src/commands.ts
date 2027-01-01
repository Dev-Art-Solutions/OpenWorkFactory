import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type DoctorProbes, realDoctorProbes, renderDoctor, runDoctor } from './doctor';
import { pilotForge, pilotWork, readPilotConfig } from './pilot';
import { renderVersion, versionInfo } from './version';
import {
  LocalDeliveryAdapter,
  LocalKnowledgeProvider,
  LocalNotificationAdapter,
  LocalTaskSource,
  checkSpecKitCli,
  discoverSpecKitFeature,
  importLocalTasks,
  importSpecKitFeature,
  initSpecKitFeature,
  parsePackDocument,
  readSpecKitLock,
  setSpecKitChecks,
  syncSpecKitStatus,
} from '@archon/factory-adapters';
import {
  PACK_TEMPLATES,
  type WorkflowMap,
  cancelTask,
  decisionInbox,
  dispatch,
  dispatchRefinement,
  evidenceView,
  installRoleDefaults,
  operationsBoard,
  packRegistry,
  projectControls,
  reconcile,
  recordWorkflowMappings,
  renderBoard,
  renderEvidence,
  renderTaskDetail,
  retryTask,
  roleRegistry,
  setTaskPriority,
} from '@archon/factory-control';
import {
  type DecisionRequest,
  FactoryError,
  type KnowledgeDocument,
  type Project,
  type Task,
  decisionStatusSchema,
  decisionTypeSchema,
  newId,
  prioritySchema,
  riskSchema,
  taskStatusSchema,
  taskTypeSchema,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  LocalArtifactStore,
  artifactRepository,
  claimService,
  createWorkspace,
  decisionRepository,
  deliveryRepository,
  getWorkspace,
  knowledgeApprovalRepository,
  latestRunId,
  notificationRepository,
  projectRepository,
  taskRepository,
} from '@archon/factory-store';

/**
 * `owf` factory commands over one OWF home. `runFactoryCli(argv, env)` returns
 * the exit code and writes its output through `env.out` (stdout) and `env.err`.
 * Exit codes: 0 ok, 1 refused by the domain (typed error), 2 usage error.
 */

export interface CliEnv {
  db: FactoryDb;
  /** The OWF home (ARCHON_HOME); the current workspace is recorded in it. */
  home: string;
  out: (line: string) => void;
  err: (line: string) => void;
  clock?: () => Date;
  /** The Spec Kit pin (default: the repository's integrations/spec-kit/spec-kit.lock.json). */
  specKitLock?: string;
  /** `owf doctor` probes; tests replace them, the default runs the real ones. */
  doctorProbes?: DoctorProbes;
  /** Environment the doctor reads its endpoints from (default `process.env`). */
  doctorEnv?: Record<string, string | undefined>;
}

/** `engines.bun` of vendor/archon/package.json: the one Bun version this checkout supports. */
function pinnedBunVersion(): string | undefined {
  try {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dir, '../../../package.json'), 'utf8')
    ) as { engines?: { bun?: string } };
    return pkg.engines?.bun;
  } catch {
    return undefined;
  }
}

export const FACTORY_COMMANDS = [
  'init',
  'project',
  'task',
  'epic',
  'import',
  'decision',
  'knowledge',
  'delivery',
  'notifications',
  'speckit',
  'scheduler',
  'inbox',
  'workpack',
  'board',
  'doctor',
  'pilot',
  'version',
] as const;

const USAGE = `Usage: owf <command> [options] [--json]

  owf version                                        the OpenWorkFactory version, engine, schema and upstream pins
  owf init [--name <workspace>]                     create the local workspace (once per OWF home)
  owf doctor                                         what this machine can do, found by probing it:
                       runtime, home, database (required); git, Ollama, InferHub, Spec Kit, Docker, Harness2
  owf project create --name <n> [--kind code|content] [--source-ref <ref>]
  owf project list
  owf project get <name>
  owf task create --project <name> --title <t> [--type feature] [--priority p2] [--risk low]
                  [--criterion <text>]... [--depends-on <externalId>]... [--ready] [--idem <key>]
  owf task list --project <name> [--status <S>]
  owf task get <externalId>
  owf task claim <externalId> --owner <worker> [--lease-ms 600000]
  owf task update <externalId> --version <n> [--title <t>] [--priority <p>] [--risk <r>] [--status <S>]
  owf task attach <externalId> <file> [--type <artifact type>] [--mime <type>]   (needs a run: claim first)
  owf task artifacts <externalId>
  owf import <file.yaml|file.md> --project <name>      stable ids; re-import updates, never duplicates
  owf decision request <externalId> --question <q> [--type clarification] [--option id=label]...
                       [--recommendation <r>] [--consequence <c>]
  owf decision list [--task <externalId>] [--status open|answered]
  owf decision answer <decisionId> --answer <a> --version <n> [--by <who>]
  owf knowledge search <query> --project <name> [--category <c>]... [--limit 10] [--all] [--dir <folder>]
  owf knowledge get <id> --project <name> [--version <v>] [--dir <folder>]
  owf knowledge versions <id> --project <name> [--dir <folder>]
  owf knowledge propose --project <name> --category <c> --title <t> (--body <text> | --file <path>)
                       --author <who> [--source-ref <ref>]          (lands as proposed, never approved)
  owf knowledge approve <id> --version <v> --by <who> --project <name> [--reason <r>]
  owf knowledge reject <id> --version <v> --by <who> --reason <r> --project <name>
  owf knowledge policies --project <name>     mandatory policies, in full (refuses if one cannot load)
                       (knowledge folder defaults to <OWF home>/knowledge; --all includes unapproved)
  owf delivery manifest <externalId>                  what would be delivered, and its digest
  owf delivery approve <externalId> --digest <d> --by <who>
  owf delivery deliver <externalId> --digest <d> --target folder:<dir>|patch:<file>|branch:<repo>#<name>
  owf delivery list <externalId>
  owf notifications
  owf speckit discover --feature <specs/NNN-name> [--worktree <dir>]     read a feature's artifacts
  owf speckit import --feature <specs/NNN-name> --project <name> [--worktree <dir>]
                       (only an Approved spec; stable ids; checked tasks are not imported as done)
  owf speckit status [--bin <specify>]                is the pinned CLI installed? (never installs)
  owf speckit init --feature <specs/NNN-name> --title <t> --summary <s> [--requirement <r>]... [--worktree <dir>]
                       (creates only missing files; the spec is a PO draft)
  owf speckit check <T###> --feature <dir> --revision <sha> [--undo] [--worktree <dir>]
  owf speckit sync --feature <dir> --project <name> --revision <sha> [--worktree <dir>]
                       (marks [x] for tasks OWF finished; a changed tasks.md is a version_conflict)
  owf epic create --project <name> --title <t> [...task create options]
  owf epic add <epicExternalId> --title <t> [--type feature] [--priority p2] [--risk low]
  owf epic children <epicExternalId>
  owf project limits <name> [--max-active <n>] [--weight <w>]
  owf task cancel <externalId> --reason <r> --policy <policy://…>
  owf task retry <externalId>                          RETRY_WAIT → READY (an operator retry)
  owf task priority <externalId> --priority p0|p1|p2|p3
  owf scheduler map --profile <engineering|content|…> --workflow <name@version>
  owf scheduler status [--project <name>]
  owf scheduler pause|drain|stop|resume --project <name> [--reason <r>]
  owf scheduler settle                                record drained projects
  owf scheduler dispatch [--slots <n>] [--owner <worker>] [--lease-ms 600000]
  owf scheduler refine [--max-refining <n>]
  owf scheduler reconcile [--max-attempts 3]
  owf board [--project <name>] [--all]               projects and tasks by stage (--all adds done)
  owf board task <externalId>                         runs, blockers and the controls that apply now
  owf board evidence <externalId> [--width <cols>]    approvals on exact revisions (stale ones disable the action),
                       gates, inference and cost, deployments, knowledge and harness versions
  owf inbox list [--project <name>]
  owf inbox answer <groupId> --answer <a> --revision <n>    (answered as the local OS user)
  owf workpack templates                                  starter packs (research-report, content, data, custom)
  owf workpack template <name> [--out <file.json>]        a starter pack to edit and import
  owf workpack import <file.json|.yaml> [--capability <c>]...   validate, then publish roles, workflows, MCP grants
                       (installs the default roles first; capabilities default: delivery, notification)
  owf workpack export <packId> [--version <n>] [--out <file.json>]
  owf workpack list
  owf workpack tools --role <roleId> [--version <n>]      MCP tools the imported packs grant that role version
  owf pilot forge --dir <d> --from <repo> [--branch main]   a local sandbox forge whose main only a person merges
  owf pilot work <externalId> --config <pilot.json>        one claimed task: developer, G2 build, G3 review,
                       branch pushed to the sandbox forge; stops at approval (docs/operations/supervised-pilot.md)`;

class UsageError extends Error {}

const WORKSPACE_FILE = 'owf-workspace.json';

function readWorkspaceId(home: string): string {
  const file = join(home, WORKSPACE_FILE);
  if (!existsSync(file)) throw new UsageError('no workspace yet: run `owf init` first');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { workspaceId?: unknown };
  if (typeof parsed.workspaceId !== 'string')
    throw new UsageError(`${file} is not a workspace record`);
  return parsed.workspaceId;
}

function enumValue<T>(
  schema: { safeParse(v: unknown): { success: boolean; data?: T } },
  value: string | undefined,
  flag: string,
  fallback: T
): T {
  if (value === undefined) return fallback;
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UsageError(`--${flag}: invalid value ${JSON.stringify(value)}`);
  return parsed.data as T;
}

function required(values: Record<string, unknown>, flag: string): string {
  const v = values[flag];
  if (typeof v !== 'string' || v.length === 0) throw new UsageError(`--${flag} is required`);
  return v;
}

function positiveInt(values: Record<string, unknown>, flag: string, fallback?: number): number {
  const raw = values[flag];
  if (raw === undefined) {
    if (fallback === undefined) throw new UsageError(`--${flag} is required`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${flag} must be a positive integer`);
  return n;
}

const WORKFLOWS_FILE = 'owf-workflows.json';

function readWorkflows(home: string): WorkflowMap {
  const file = join(home, WORKFLOWS_FILE);
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8')) as WorkflowMap;
}

/**
 * The local CLI runs as the OS user who owns the OWF home; that session is the
 * authentication boundary of the standalone install, so it is the principal.
 */
function sessionPrincipal(): string {
  return `local:${userInfo().username}`;
}

const MIME: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.html': 'text/html',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.pdf': 'application/pdf',
};

function mimeOf(file: string): string {
  return MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

function taskLine(t: Task, version?: number): string {
  return `${t.externalId}\t${t.status}\t${t.priority}\t${t.type}\t${t.title}${version !== undefined ? `\tv${version}` : ''}`;
}

export async function runFactoryCli(argv: string[], env: CliEnv): Promise<number> {
  const json = argv.includes('--json');
  const print = (human: string[] | string, data: unknown) => {
    if (json) env.out(JSON.stringify(data));
    else for (const line of Array.isArray(human) ? human : [human]) env.out(line);
  };
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: 'boolean' },
        name: { type: 'string' },
        kind: { type: 'string' },
        'source-ref': { type: 'string' },
        project: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        type: { type: 'string' },
        priority: { type: 'string' },
        risk: { type: 'string' },
        status: { type: 'string' },
        criterion: { type: 'string', multiple: true },
        'depends-on': { type: 'string', multiple: true },
        ready: { type: 'boolean' },
        idem: { type: 'string' },
        owner: { type: 'string' },
        'lease-ms': { type: 'string' },
        version: { type: 'string' },
        question: { type: 'string' },
        option: { type: 'string', multiple: true },
        recommendation: { type: 'string' },
        consequence: { type: 'string' },
        task: { type: 'string' },
        answer: { type: 'string' },
        by: { type: 'string' },
        mime: { type: 'string' },
        body: { type: 'string' },
        file: { type: 'string' },
        author: { type: 'string' },
        reason: { type: 'string' },
        digest: { type: 'string' },
        target: { type: 'string' },
        worktree: { type: 'string' },
        feature: { type: 'string' },
        bin: { type: 'string' },
        summary: { type: 'string' },
        requirement: { type: 'string', multiple: true },
        revision: { type: 'string' },
        undo: { type: 'boolean' },
        category: { type: 'string', multiple: true },
        limit: { type: 'string' },
        all: { type: 'boolean' },
        dir: { type: 'string' },
        'max-active': { type: 'string' },
        weight: { type: 'string' },
        policy: { type: 'string' },
        profile: { type: 'string' },
        workflow: { type: 'string' },
        slots: { type: 'string' },
        'max-refining': { type: 'string' },
        'max-attempts': { type: 'string' },
        capability: { type: 'string', multiple: true },
        out: { type: 'string' },
        role: { type: 'string' },
        width: { type: 'string' },
        config: { type: 'string' },
        from: { type: 'string' },
        branch: { type: 'string' },
      },
    });
    const [command, sub, arg] = positionals;
    const now = () => (env.clock ?? (() => new Date()))();

    if (command === 'version') {
      if (sub !== undefined) throw new UsageError('version');
      const info = versionInfo();
      print(renderVersion(info), info);
      return 0;
    }

    if (command === 'doctor') {
      if (sub !== undefined) throw new UsageError('doctor');
      const lockPath =
        env.specKitLock ??
        resolve(import.meta.dir, '../../../../../integrations/spec-kit/spec-kit.lock.json');
      const report = await runDoctor(
        {
          home: env.home,
          pinnedBun: pinnedBunVersion(),
          db: env.db,
          specKit: async () => checkSpecKitCli(readSpecKitLock(lockPath)),
          env: env.doctorEnv ?? process.env,
        },
        env.doctorProbes ?? realDoctorProbes()
      );
      print(renderDoctor(report), report);
      return report.ok ? 0 : 1;
    }

    if (command === 'init') {
      const file = join(env.home, WORKSPACE_FILE);
      if (existsSync(file)) {
        const id = readWorkspaceId(env.home);
        const ws = await getWorkspace(env.db, id);
        print(`workspace ${ws?.name ?? '?'} (${id}) already initialized`, {
          workspaceId: id,
          name: ws?.name,
          created: false,
        });
        return 0;
      }
      const ws = await createWorkspace(env.db, {
        schemaVersion: 1,
        id: newId(),
        name: (values.name as string | undefined) ?? 'local',
        integrationConfigRefs: [],
        policies: {},
        createdAt: now().toISOString(),
      });
      writeFileSync(file, `${JSON.stringify({ workspaceId: ws.id, name: ws.name }, null, 2)}\n`);
      print(`workspace ${ws.name} (${ws.id}) created`, {
        workspaceId: ws.id,
        name: ws.name,
        created: true,
      });
      return 0;
    }

    if (!FACTORY_COMMANDS.includes(command as (typeof FACTORY_COMMANDS)[number]))
      throw new UsageError(`unknown command ${command ?? ''}`.trim());
    const workspaceId = readWorkspaceId(env.home);
    const projects = projectRepository(env.db, workspaceId);
    const tasks = taskRepository(env.db, workspaceId);
    const local = new LocalTaskSource(env.db, workspaceId, { clock: env.clock });
    const projectByName = async (name: string): Promise<Project> => {
      const found = (await projects.list()).find(p => p.name === name);
      if (!found) throw new FactoryError('not_found', `no project named ${name}`);
      return found;
    };
    const taskByExternal = async (externalId: string | undefined) => {
      if (!externalId) throw new UsageError('a task external id is required');
      const found = await tasks.getByExternalId('local', externalId);
      if (!found) throw new FactoryError('not_found', `no local task ${externalId}`);
      return found;
    };

    if (command === 'project') {
      if (sub === 'create') {
        const kind = (values.kind as string | undefined) ?? 'code';
        if (kind !== 'code' && kind !== 'content')
          throw new UsageError('--kind is code or content');
        const name = required(values, 'name');
        const project = await projects.create({
          schemaVersion: 1,
          id: newId(),
          workspaceId,
          name,
          sourceRef: (values['source-ref'] as string | undefined) ?? `local:${name}`,
          repositoryRefs: [],
          knowledgeRefs: [],
          workflowProfile: kind === 'code' ? 'engineering' : 'content',
          priorityWeight: 0,
          maxActiveTasks: 1,
          enabled: true,
          privacyPolicy: 'local_only',
        });
        print(`project ${project.name} (${project.workflowProfile}) created`, project);
        return 0;
      }
      if (sub === 'list') {
        const list = await projects.list();
        print(
          list.map(p => `${p.name}\t${p.workflowProfile}\t${p.sourceRef}`),
          list
        );
        return 0;
      }
      if (sub === 'get') {
        const p = await projectByName(arg ?? required(values, 'name'));
        print([`${p.name}\t${p.workflowProfile}\t${p.sourceRef}\t${p.privacyPolicy}`], p);
        return 0;
      }
      if (sub === 'limits') {
        const p = await projectByName(arg ?? required(values, 'name'));
        const limits: { maxActiveTasks?: number; priorityWeight?: number } = {};
        if (values['max-active'] !== undefined)
          limits.maxActiveTasks = positiveInt(values, 'max-active');
        if (values.weight !== undefined) {
          const w = Number(values.weight);
          if (!Number.isInteger(w) || w < 0)
            throw new UsageError('--weight must be an integer >= 0');
          limits.priorityWeight = w;
        }
        if (Object.keys(limits).length === 0)
          throw new UsageError('--max-active or --weight is required');
        const updated = await projectControls(env.db, workspaceId, { clock: env.clock }).setLimits(
          p.id,
          limits
        );
        print(
          `project ${updated.name}: max active ${updated.maxActiveTasks}, weight ${updated.priorityWeight}`,
          updated
        );
        return 0;
      }
      throw new UsageError('project create|list|get|limits');
    }

    const createFromFlags = async (type: Task['type']) => {
      const title = required(values, 'title');
      const priority = enumValue(
        prioritySchema,
        values.priority as string | undefined,
        'priority',
        'p2'
      );
      const risk = enumValue(riskSchema, values.risk as string | undefined, 'risk', 'low');
      const project = await projectByName(required(values, 'project'));
      const dependencies: string[] = [];
      for (const dep of (values['depends-on'] as string[] | undefined) ?? [])
        dependencies.push((await taskByExternal(dep)).task.id);
      const ref = await local.createTask(
        project.id,
        {
          title,
          description: (values.description as string | undefined) ?? '',
          type,
          priority,
          risk,
          acceptanceCriteria: (values.criterion as string[] | undefined) ?? [],
          dependencies,
          status: values.ready ? 'READY' : 'DISCOVERED',
        },
        (values.idem as string | undefined) ?? `cli-${newId()}`
      );
      const created = await taskByExternal(ref.externalId);
      print(`created ${taskLine(created.task, created.version)}`, {
        ...created.task,
        version: created.version,
      });
      return 0;
    };

    if (command === 'task') {
      if (sub === 'create')
        return await createFromFlags(
          enumValue(taskTypeSchema, values.type as string | undefined, 'type', 'feature')
        );
      if (sub === 'list') {
        const project = await projectByName(required(values, 'project'));
        const status =
          values.status === undefined
            ? undefined
            : enumValue(taskStatusSchema, values.status as string, 'status', 'READY');
        const list = await tasks.listByProject(project.id, status ? { status } : {});
        print(
          list.map(v => taskLine(v.task, v.version)),
          list.map(v => ({ ...v.task, version: v.version }))
        );
        return 0;
      }
      if (sub === 'get') {
        const found = await taskByExternal(arg);
        print(
          [
            taskLine(found.task, found.version),
            ...found.task.acceptanceCriteria.map(c => `  - ${c}`),
          ],
          { ...found.task, version: found.version }
        );
        return 0;
      }
      if (sub === 'claim') {
        const found = await taskByExternal(arg);
        const leaseMs = Number.parseInt((values['lease-ms'] as string | undefined) ?? '600000', 10);
        const claim = await claimService(env.db, workspaceId, { clock: env.clock }).claim({
          taskId: found.task.id,
          owner: required(values, 'owner'),
          expectedVersion: found.version,
          leaseMs,
          workflowVersion: 'local@1',
          contextSnapshotId: newId(),
        });
        print(
          `claimed ${arg} run ${claim.runId} fence ${claim.fencingToken} until ${claim.expiresAt}`,
          claim
        );
        return 0;
      }
      if (sub === 'update') {
        const found = await taskByExternal(arg);
        const version = required(values, 'version');
        const patch: Record<string, unknown> = {};
        if (values.title !== undefined) patch.title = values.title;
        if (values.description !== undefined) patch.description = values.description;
        if (values.priority !== undefined)
          patch.priority = enumValue(prioritySchema, values.priority as string, 'priority', 'p2');
        if (values.risk !== undefined)
          patch.risk = enumValue(riskSchema, values.risk as string, 'risk', 'low');
        if (values.status !== undefined)
          patch.status = enumValue(taskStatusSchema, values.status as string, 'status', 'READY');
        if (Object.keys(patch).length === 0) throw new UsageError('nothing to update');
        const updated = await local.updateTask(
          { source: 'local', externalId: found.task.externalId },
          patch,
          version,
          (values.idem as string | undefined) ?? `cli-${newId()}`
        );
        const after = await taskByExternal(updated.externalId);
        print(`updated ${taskLine(after.task, after.version)}`, {
          ...after.task,
          version: after.version,
        });
        return 0;
      }
      if (sub === 'attach') {
        const file = positionals[3];
        if (!file) throw new UsageError('task attach <externalId> <file>');
        const found = await taskByExternal(arg);
        const runId = await latestRunId(env.db, workspaceId, found.task.id);
        if (!runId)
          throw new FactoryError('invalid_transition', `${arg} has no run yet; claim it first`);
        const bytes = readFileSync(resolve(file));
        const store = await LocalArtifactStore.open(join(env.home, 'artifacts'), {
          maxBytes: 100 * 1024 * 1024,
        });
        const artifact = await artifactRepository(env.db, store, workspaceId, {
          clock: env.clock,
        }).save({
          projectId: found.task.projectId,
          taskId: found.task.id,
          runId,
          type: (values.type as string | undefined) ?? 'attachment',
          name: basename(file),
          mime: (values.mime as string | undefined) ?? mimeOf(file),
          sensitivity: 'internal',
          createdBy: 'cli',
          retentionPolicy: 'forever',
          bytes,
        });
        const ref = await local.attachArtifact(
          { source: 'local', externalId: found.task.externalId },
          {
            artifactId: artifact.id,
            name: artifact.name,
            mime: artifact.mime,
            sha256: artifact.sha256,
            size: artifact.size,
          },
          (values.idem as string | undefined) ?? `cli-${newId()}`
        );
        print(
          `attached ${artifact.name} (${artifact.size} bytes, sha256 ${artifact.sha256}) as ${ref.externalId}`,
          {
            ...artifact,
            ref,
          }
        );
        return 0;
      }
      if (sub === 'artifacts') {
        const found = await taskByExternal(arg);
        const store = await LocalArtifactStore.open(join(env.home, 'artifacts'), {
          maxBytes: 100 * 1024 * 1024,
        });
        const list = await artifactRepository(env.db, store, workspaceId).listByTask(found.task.id);
        print(
          list.map(a => `${a.id}\t${a.type}\t${a.name}\t${a.size}\t${a.sha256}`),
          list
        );
        return 0;
      }
      if (sub === 'cancel') {
        const found = await taskByExternal(arg);
        const result = await cancelTask(
          env.db,
          workspaceId,
          {
            taskId: found.task.id,
            expectedVersion: found.version,
            by: sessionPrincipal(),
            reason: required(values, 'reason'),
            policy: required(values, 'policy'),
          },
          { clock: env.clock }
        );
        print(
          `cancelled ${arg} (was ${result.from}; runs cancelled: ${result.cancelledRuns.length})`,
          result
        );
        return 0;
      }
      if (sub === 'retry') {
        const found = await taskByExternal(arg);
        const result = await retryTask(env.db, workspaceId, found.task.id, found.version, {
          clock: env.clock,
        });
        print(`${arg} is READY again (v${result.version})`, result);
        return 0;
      }
      if (sub === 'priority') {
        const found = await taskByExternal(arg);
        const priority = enumValue(prioritySchema, required(values, 'priority'), 'priority', 'p2');
        const result = await setTaskPriority(
          env.db,
          workspaceId,
          found.task.id,
          found.version,
          priority
        );
        print(`${arg} priority ${priority} (v${result.version})`, { ...result, priority });
        return 0;
      }
      throw new UsageError(
        'task create|list|get|claim|update|attach|artifacts|cancel|retry|priority'
      );
    }

    if (command === 'epic') {
      if (sub === 'create') return await createFromFlags('epic');
      if (sub === 'add') {
        const epic = await taskByExternal(arg);
        const ref = await local.createChildTask(
          { source: 'local', externalId: epic.task.externalId },
          {
            title: required(values, 'title'),
            description: (values.description as string | undefined) ?? '',
            type: enumValue(taskTypeSchema, values.type as string | undefined, 'type', 'feature'),
            priority: enumValue(
              prioritySchema,
              values.priority as string | undefined,
              'priority',
              'p2'
            ),
            risk: enumValue(riskSchema, values.risk as string | undefined, 'risk', 'low'),
            acceptanceCriteria: (values.criterion as string[] | undefined) ?? [],
          },
          (values.idem as string | undefined) ?? `cli-${newId()}`
        );
        const child = await taskByExternal(ref.externalId);
        print(`added ${taskLine(child.task, child.version)}`, {
          ...child.task,
          version: child.version,
        });
        return 0;
      }
      if (sub === 'children') {
        const epic = await taskByExternal(arg);
        const children = await local.listChildren({
          source: 'local',
          externalId: epic.task.externalId,
        });
        print(
          children.map(c => taskLine(c)),
          children
        );
        return 0;
      }
      throw new UsageError('epic create|add|children');
    }

    if (command === 'import') {
      const file = sub;
      if (!file) throw new UsageError('import <file> --project <name>');
      const projectName = required(values, 'project');
      const text = readFileSync(resolve(file), 'utf8');
      const project = await projectByName(projectName);
      const report = await importLocalTasks(env.db, local, workspaceId, project.id, file, text, {
        clock: env.clock,
      });
      print(
        [
          `imported ${file}: ${report.created.length} created, ${report.updated.length} updated, ${report.unchanged.length} unchanged, ${report.skipped.length} skipped`,
          ...report.skipped.map(s => `  skipped ${s.externalId}: ${s.reason}`),
        ],
        report
      );
      return 0;
    }

    if (command === 'knowledge') {
      const KNOWLEDGE_SUBS = [
        'search',
        'get',
        'versions',
        'propose',
        'approve',
        'reject',
        'policies',
      ];
      if (!KNOWLEDGE_SUBS.includes(sub ?? ''))
        throw new UsageError(`knowledge ${KNOWLEDGE_SUBS.join('|')}`);
      if (!arg && sub !== 'propose' && sub !== 'policies')
        throw new UsageError(`knowledge ${sub} needs ${sub === 'search' ? 'a query' : 'an id'}`);
      const decidedBy = sub === 'approve' || sub === 'reject' ? required(values, 'by') : '';
      const decidedVersion =
        sub === 'approve' || sub === 'reject' ? required(values, 'version') : '';
      const reason =
        sub === 'reject' ? required(values, 'reason') : (values.reason as string | undefined);
      const limit = values.limit === undefined ? 10 : Number.parseInt(values.limit as string, 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new UsageError('--limit must be 1..100');
      const project = await projectByName(required(values, 'project'));
      const knowledge = new LocalKnowledgeProvider(
        resolve((values.dir as string | undefined) ?? join(env.home, 'knowledge')),
        {
          workspaceId,
          projects: await projects.list(),
          clock: env.clock,
          approvals: knowledgeApprovalRepository(env.db, workspaceId, { clock: env.clock }),
        }
      );
      const docLine = (d: KnowledgeDocument) =>
        `${d.id}@${d.version}\t${d.status}\t${d.category}\t${d.title}\t${d.sourceRef}`;
      const scope = { workspaceId, projectId: project.id };
      const warn = () => {
        for (const p of knowledge.problems()) env.err(`owf: skipped ${p}`);
      };
      if (sub === 'search') {
        const hits = await knowledge.search(scope, arg, {
          ...(values.category ? { categories: values.category as string[] } : {}),
          approvedOnly: !values.all,
          limit,
        });
        warn();
        print(
          hits.map(
            h =>
              `${h.score.toFixed(4)}\t${h.document.id}@${h.document.version}\t${h.document.status}\t${h.document.category}\t${h.document.title}\t${h.document.sourceRef}`
          ),
          hits
        );
        return 0;
      }
      if (sub === 'get') {
        const doc = await knowledge.get(scope, arg, values.version as string | undefined);
        warn();
        print(
          [
            `${doc.id}@${doc.version}\t${doc.status}\t${doc.category}\t${doc.title}\t${doc.sourceRef}`,
            '',
            doc.body,
          ],
          doc
        );
        return 0;
      }
      if (sub === 'propose') {
        const categories = (values.category as string[] | undefined) ?? [];
        if (categories.length !== 1) throw new UsageError('knowledge propose needs one --category');
        const body =
          values.file !== undefined
            ? readFileSync(resolve(values.file as string), 'utf8')
            : required(values, 'body');
        const candidate = {
          category: categories[0] as string,
          title: required(values, 'title'),
          body,
          sourceRef: (values['source-ref'] as string | undefined) ?? 'cli',
          author: required(values, 'author'),
        };
        // Without --idem the same proposal maps to the same key, so a repeat never duplicates.
        const idem =
          (values.idem as string | undefined) ??
          `cli-${createHash('sha256').update(JSON.stringify(candidate)).digest('hex').slice(0, 32)}`;
        const ref = await knowledge.propose(scope, candidate, idem);
        const doc = await knowledge.get(scope, ref.externalId, ref.version);
        warn();
        print(`proposed ${docLine(doc)}`, doc);
        return 0;
      }
      if (sub === 'approve' || sub === 'reject') {
        const id = arg as string;
        const doc =
          sub === 'approve'
            ? await knowledge.approve(scope, id, decidedVersion, {
                decidedBy,
                ...(reason ? { reason } : {}),
              })
            : await knowledge.reject(scope, id, decidedVersion, {
                decidedBy,
                reason: reason ?? '',
              });
        warn();
        print(`${sub === 'approve' ? 'approved' : 'rejected'} ${docLine(doc)}`, doc);
        return 0;
      }
      if (sub === 'policies') {
        const list = await knowledge.mandatoryPolicies(scope);
        warn();
        print(
          list.flatMap(d => [`== ${d.id}@${d.version} ${d.title} (${d.sourceRef})`, d.body, '']),
          list
        );
        return 0;
      }
      const versions = await knowledge.versions(scope, arg as string);
      warn();
      if (versions.length === 0)
        throw new FactoryError('not_found', `no knowledge ${arg} in this scope`);
      print(
        versions.map(
          d => `${d.id}@${d.version}\t${d.status}\t${d.contentHash.slice(0, 12)}\t${d.sourceRef}`
        ),
        versions
      );
      return 0;
    }

    if (command === 'speckit') {
      if (sub === 'status') {
        const lock = readSpecKitLock(
          env.specKitLock ??
            resolve(import.meta.dir, '../../../../../integrations/spec-kit/spec-kit.lock.json')
        );
        const st = await checkSpecKitCli(lock, {
          ...(values.bin ? { bin: values.bin as string } : {}),
        });
        print(
          st.status === 'ok'
            ? [`ok spec-kit ${st.found}`]
            : [
                `${st.status === 'missing' ? 'MISSING' : 'WRONG'} spec-kit: pinned ${st.pinned}${st.found ? `, found ${st.found}` : ''}`,
                `install: ${st.install}`,
                'discover and import still work: they read the feature files directly',
              ],
          st
        );
        return st.status === 'ok' ? 0 : st.status === 'missing' ? 3 : 4;
      }
      if (!['discover', 'import', 'init', 'check', 'sync'].includes(sub ?? ''))
        throw new UsageError('speckit discover|import|init|check|sync|status');
      const featurePath = required(values, 'feature');
      const worktree = resolve((values.worktree as string | undefined) ?? '.');
      if (sub === 'init') {
        const report = initSpecKitFeature(worktree, featurePath, {
          title: required(values, 'title'),
          summary: required(values, 'summary'),
          requirements: (values.requirement as string[] | undefined) ?? [],
          date: now().toISOString().slice(0, 10),
        });
        print(
          [
            ...report.created.map(f => `created ${f}`),
            ...report.kept.map(f => `kept ${f} (already there, not touched)`),
          ],
          report
        );
        return 0;
      }
      if (sub === 'check') {
        const revision = required(values, 'revision');
        if (!arg || !/^T\d{3,}$/.test(arg)) throw new UsageError('speckit check <T###>');
        const result = setSpecKitChecks(
          discoverSpecKitFeature(worktree, featurePath),
          { [arg]: !values.undo },
          revision
        );
        print(
          `${result.changed.length ? `${values.undo ? 'unchecked' : 'checked'} ${arg}` : `${arg} unchanged`}; revision ${result.revision}`,
          result
        );
        return 0;
      }
      if (sub === 'sync') {
        const revision = required(values, 'revision');
        const project = await projectByName(required(values, 'project'));
        const report = await syncSpecKitStatus(
          env.db,
          workspaceId,
          project.id,
          worktree,
          featurePath,
          revision
        );
        print(
          [
            `checked ${report.checked.length ? report.checked.join(', ') : 'nothing'}; revision ${report.revision}`,
            ...report.checkedButNotDone.map(
              t => `  ${t} is checked in tasks.md but not done in OWF (left as is)`
            ),
          ],
          report
        );
        return 0;
      }
      const projectName = sub === 'import' ? required(values, 'project') : '';
      const feature = discoverSpecKitFeature(worktree, featurePath);
      if (sub === 'discover') {
        print(
          [
            `${feature.feature}\t${feature.spec.title}\tstatus ${feature.spec.status}`,
            `constitution: ${feature.constitution ? 'yes' : 'no'}  plan: ${feature.plan ? 'yes' : 'no'}  tasks: ${feature.tasks ? `${feature.tasks.items.length} (${feature.tasks.items.filter(t => t.done).length} checked)` : 'no'}`,
            ...(feature.tasks ? [`revision ${feature.tasks.sha256}`] : []),
            ...feature.checklists.map(c => `checklist ${c.path}: ${c.done}/${c.total}`),
            ...(feature.tasks?.items ?? []).map(
              t =>
                `  [${t.done ? 'x' : ' '}] ${t.id}${t.parallel ? ' [P]' : ''}${t.story ? ` [${t.story}]` : ''} ${t.description}`
            ),
          ],
          feature
        );
        return 0;
      }
      const project = await projectByName(projectName);
      const report = await importSpecKitFeature(env.db, local, workspaceId, project.id, feature, {
        clock: env.clock,
      });
      print(
        [
          `imported ${feature.feature}: ${report.created.length} created, ${report.updated.length} updated, ${report.unchanged.length} unchanged, ${report.skipped.length} skipped`,
          ...report.skipped.map(sk => `  skipped ${sk.externalId}: ${sk.reason}`),
        ],
        report
      );
      return 0;
    }

    if (command === 'workpack') {
      const capabilities = new Set([
        'delivery',
        'notification',
        ...((values.capability as string[] | undefined) ?? []),
      ]);
      const packs = packRegistry(env.db, workspaceId, { capabilities, clock: env.clock });
      const write = (data: unknown, label: string) => {
        const text = `${JSON.stringify(data, null, 2)}\n`;
        const out = values.out as string | undefined;
        if (out) {
          if (existsSync(resolve(out)))
            throw new FactoryError(
              'conflict',
              `${resolve(out)} already exists; it is not overwritten`
            );
          writeFileSync(resolve(out), text, { flag: 'wx' });
          print(`wrote ${label} to ${resolve(out)}`, { file: resolve(out) });
        } else env.out(text.trimEnd());
      };
      if (sub === 'templates') {
        const list = Object.entries(PACK_TEMPLATES).map(([name, p]) => ({
          name,
          id: p.id,
          description: p.description,
        }));
        print(
          list.map(t => `${t.name}\t${t.description}`),
          list
        );
        return 0;
      }
      if (sub === 'template') {
        const template = arg ? PACK_TEMPLATES[arg] : undefined;
        if (!template)
          throw new UsageError(
            `workpack template <name>: one of ${Object.keys(PACK_TEMPLATES).join(', ')}`
          );
        write(template, `template ${arg}`);
        return 0;
      }
      if (sub === 'import') {
        if (!arg) throw new UsageError('workpack import <file.json|file.yaml>');
        const file = resolve(arg);
        const document = parsePackDocument(file, readFileSync(file, 'utf8'));
        await installRoleDefaults(roleRegistry(env.db, workspaceId, { clock: env.clock }));
        const result = await packs.import(document, sessionPrincipal());
        const pack = await packs.export(
          (document as { id: string }).id,
          (document as { version: number }).version
        );
        print(
          `${result.created ? 'imported' : 'already imported'} pack ${pack.id} v${pack.version} (${pack.roles.length} roles, ${pack.workflows.length} workflows, ${pack.mcpTools.length} MCP tools)`,
          { ...result, id: pack.id, version: pack.version }
        );
        return 0;
      }
      if (sub === 'export') {
        if (!arg) throw new UsageError('workpack export <packId>');
        const version = values.version === undefined ? undefined : positiveInt(values, 'version');
        write(await packs.export(arg, version), `pack ${arg}`);
        return 0;
      }
      if (sub === 'list') {
        const list = await packs.list();
        print(
          list.map(
            p =>
              `${p.id}\tv${p.version}\t${p.contentHash.slice(0, 12)}\t${p.importedBy}\t${p.importedAt}`
          ),
          list
        );
        return 0;
      }
      if (sub === 'tools') {
        const tools = await packs.mcpTools(
          required(values, 'role'),
          positiveInt(values, 'version', 1)
        );
        print(
          tools.map(t => `${t.id}\t${t.effect}\t${t.description}`),
          tools
        );
        return 0;
      }
      throw new UsageError('workpack templates|template|import|export|list|tools');
    }

    if (command === 'notifications') {
      const list = await notificationRepository(env.db, workspaceId).list();
      print(
        list.map(n => `${n.createdAt}\t${n.recipient}\t${n.subject}`),
        list
      );
      return 0;
    }

    if (command === 'delivery') {
      if (!['manifest', 'approve', 'deliver', 'list'].includes(sub ?? ''))
        throw new UsageError('delivery manifest|approve|deliver|list');
      const digest = sub === 'approve' || sub === 'deliver' ? required(values, 'digest') : '';
      const by = sub === 'approve' ? required(values, 'by') : '';
      const target = sub === 'deliver' ? required(values, 'target') : '';
      const found = await taskByExternal(arg);
      const store = await LocalArtifactStore.open(join(env.home, 'artifacts'), {
        maxBytes: 100 * 1024 * 1024,
      });
      const deliveries = deliveryRepository(env.db, workspaceId, { clock: env.clock });
      const adapter = new LocalDeliveryAdapter(env.db, workspaceId, {
        store,
        notifier: new LocalNotificationAdapter(env.db, workspaceId, { clock: env.clock }),
        clock: env.clock,
      });
      if (sub === 'manifest') {
        const { manifest, digest: d } = await adapter.manifest(found.task.id);
        print(
          [`digest ${d}`, ...manifest.artifacts.map(a => `  ${a.name}\t${a.size}\t${a.sha256}`)],
          { digest: d, manifest }
        );
        return 0;
      }
      if (sub === 'approve') {
        const approval = await deliveries.approve(found.task.id, digest, by);
        print(`approved ${digest} for ${arg} by ${approval.decidedBy}`, approval);
        return 0;
      }
      if (sub === 'deliver') {
        const { manifest } = await adapter.manifest(found.task.id);
        const receipt = await adapter.deliver(
          { taskId: found.task.id, target, artifacts: manifest.artifacts, digest },
          (values.idem as string | undefined) ?? `cli-${newId()}`
        );
        print(`delivered ${arg} to ${receipt.location}`, receipt);
        return 0;
      }
      const list = await deliveries.listByTask(found.task.id);
      print(
        list.map(d => `${d.createdAt}\t${d.digest.slice(0, 12)}\t${d.location}`),
        list
      );
      return 0;
    }

    if (command === 'scheduler') {
      const controls = projectControls(env.db, workspaceId, { clock: env.clock });
      if (sub === 'map') {
        const profile = required(values, 'profile');
        const spec = required(values, 'workflow');
        const at = spec.lastIndexOf('@');
        if (at <= 0 || at === spec.length - 1)
          throw new UsageError('--workflow is <name>@<version>');
        const map = {
          ...readWorkflows(env.home),
          [profile]: { workflow: spec.slice(0, at), version: spec.slice(at + 1) },
        };
        writeFileSync(join(env.home, WORKFLOWS_FILE), `${JSON.stringify(map, null, 2)}\n`);
        print(`profile ${profile} runs ${spec}`, map);
        return 0;
      }
      if (sub === 'status') {
        const p = values.project ? await projectByName(values.project as string) : undefined;
        const list = await controls.status(p?.id);
        print(
          list.map(
            s =>
              `${s.name}\t${s.state}\tin-flight ${s.inFlight}\tready ${s.ready}\twaiting ${s.waiting}${s.reason ? `\t${s.reason}` : ''}`
          ),
          list
        );
        return 0;
      }
      if (sub === 'pause' || sub === 'drain' || sub === 'stop' || sub === 'resume') {
        const p = await projectByName(required(values, 'project'));
        const reason = (values.reason as string | undefined) ?? '';
        const by = sessionPrincipal();
        if (sub === 'pause') await controls.pause(p.id, by, reason);
        if (sub === 'drain') await controls.drain(p.id, by, reason);
        if (sub === 'stop') {
          const stopped = await controls.stop(p.id, by, reason);
          print(
            `${p.name} stopped: ${stopped.parked.length} run(s) parked at their checkpoint, ${stopped.released.length} claim(s) released`,
            stopped
          );
          return 0;
        }
        if (sub === 'resume') {
          const resumed = await controls.resume(p.id, by, reason);
          print(`${p.name} active: ${resumed.woken.length} parked run(s) woken`, resumed);
          return 0;
        }
        const [status] = await controls.status(p.id);
        print(`${p.name} ${status?.state} (in-flight ${status?.inFlight})`, status);
        return 0;
      }
      if (sub === 'settle') {
        const drained = await controls.settle();
        print(drained.length ? drained.map(id => `drained ${id}`) : 'nothing drained', { drained });
        return 0;
      }
      if (sub === 'dispatch') {
        const workflows = readWorkflows(env.home);
        const mapping = await recordWorkflowMappings(env.db, workspaceId, workflows, {
          clock: env.clock,
        });
        const leaseMs = positiveInt(values, 'lease-ms', 600_000);
        const report = await dispatch(env.db, workspaceId, {
          ...(env.clock ? { clock: env.clock } : {}),
          owner: (values.owner as string | undefined) ?? 'owf-scheduler',
          leaseMs,
          contextSnapshot: () => newId(),
          ...(values.slots !== undefined ? { maxActiveRuns: positiveInt(values, 'slots') } : {}),
        });
        const lines = [
          ...report.started.map(
            s =>
              `started ${s.claim.taskId} run ${s.claim.runId} ${s.workflowVersion}${s.resumed ? ' (resumed)' : ''}`
          ),
          ...report.waiting.map(
            w => `waiting ${w.taskId} ${w.code}${w.slotKey ? ` ${w.slotKey}` : ''}`
          ),
          ...mapping.unmappedProfiles.map(
            p =>
              `no workflow for profile ${p}: owf scheduler map --profile ${p} --workflow <name@version>`
          ),
        ];
        print(lines.length ? lines : 'nothing to start', {
          ...report,
          unmappedProfiles: mapping.unmappedProfiles,
        });
        return 0;
      }
      if (sub === 'refine') {
        const result = await dispatchRefinement(env.db, workspaceId, {
          ...(env.clock ? { clock: env.clock } : {}),
          maxRefining: positiveInt(values, 'max-refining', 1),
        });
        print(
          [
            ...result.started.map(e => `refining ${e.taskId} (${e.urgency}, backlog ${e.backlog})`),
            ...result.throttled.map(t => `throttled ${t.projectId} (backlog ${t.backlog})`),
          ],
          result
        );
        return 0;
      }
      if (sub === 'reconcile') {
        const report = await reconcile(env.db, workspaceId, {
          ...(env.clock ? { clock: env.clock } : {}),
          maxAttempts: positiveInt(values, 'max-attempts', 3),
        });
        const settled = await controls.settle();
        print(
          [
            `timed out ${report.timedOut.length}, lease lost ${report.leaseLost.length}, retried ${report.retried.length}`,
            ...report.stalled.map(s => `stalled ${s.taskId} owner ${s.owner} since ${s.renewedAt}`),
            ...report.exhausted.map(e => `exhausted ${e.taskId} after ${e.attempts} attempts`),
            ...settled.map(id => `drained ${id}`),
          ],
          { ...report, drained: settled }
        );
        return 0;
      }
      throw new UsageError(
        'scheduler map|status|pause|drain|stop|resume|settle|dispatch|refine|reconcile'
      );
    }

    if (command === 'pilot') {
      if (sub === 'forge') {
        const head = await pilotForge(
          required(values, 'dir'),
          required(values, 'from'),
          (values.branch as string | undefined) ?? 'main'
        );
        print(`pilot forge ready: main at ${head}, protected`, { head });
        return 0;
      }
      if (sub === 'work') {
        const found = await taskByExternal(arg);
        const runId = await latestRunId(env.db, workspaceId, found.task.id);
        if (!runId)
          throw new FactoryError('invalid_transition', `${arg} has no run yet; claim it first`);
        const result = await pilotWork(
          { db: env.db, workspaceId, home: env.home, ...(env.clock ? { clock: env.clock } : {}) },
          found.task,
          runId,
          readPilotConfig(resolve(required(values, 'config')))
        );
        const lines = [
          `${result.externalId} ${result.outcome} (${Math.round(result.leadTimeMs / 1000)} s, ${result.rounds.length} round${result.rounds.length === 1 ? '' : 's'})`,
          ...result.rounds.map(
            r =>
              `  round ${r.round}: developer ${r.developer.terminal} ${Math.round(r.developer.ms / 1000)} s, G2 ${r.build ?? '-'}, G3 ${r.review ?? '-'}${r.reviewError ? ` (${r.reviewError})` : ''}`
          ),
          ...(result.proposal ? [`  ${result.branch} pushed; proposal ${result.proposal}`] : []),
        ];
        print(lines, result);
        return result.outcome === 'awaiting_approval' ? 0 : 1;
      }
      throw new UsageError('pilot forge|work');
    }

    if (command === 'board') {
      const board = operationsBoard(env.db, workspaceId, { clock: env.clock });
      if (sub === 'task') {
        const found = await taskByExternal(arg);
        const detail = await board.detail(found.task.id);
        print(renderTaskDetail(detail), detail);
        return 0;
      }
      if (sub === 'evidence') {
        const found = await taskByExternal(arg);
        let deliveryDigest: string | undefined;
        try {
          const store = await LocalArtifactStore.open(join(env.home, 'artifacts'), {
            maxBytes: 100 * 1024 * 1024,
          });
          const adapter = new LocalDeliveryAdapter(env.db, workspaceId, {
            store,
            notifier: new LocalNotificationAdapter(env.db, workspaceId, { clock: env.clock }),
            clock: env.clock,
          });
          deliveryDigest = (await adapter.manifest(found.task.id)).digest;
        } catch (error) {
          // Nothing deliverable yet: there is no current digest to compare approvals with.
          if (!(error instanceof FactoryError)) throw error;
        }
        const view = await evidenceView(env.db, workspaceId).forTask(
          found.task.id,
          deliveryDigest ? { deliveryDigest } : {}
        );
        const width =
          values.width !== undefined
            ? positiveInt(values, 'width')
            : (process.stdout.columns ?? 100);
        print(renderEvidence(view, { width }), view);
        return 0;
      }
      if (sub !== undefined)
        throw new UsageError(
          'board [--project <name>] [--all] | board task <externalId> | board evidence <externalId>'
        );
      const p = values.project ? await projectByName(values.project as string) : undefined;
      const view = await board.board({
        ...(p ? { projectId: p.id } : {}),
        includeDone: values.all === true,
      });
      print(renderBoard(view), view);
      return 0;
    }

    if (command === 'inbox') {
      const inbox = decisionInbox(env.db, workspaceId, { clock: env.clock });
      if (sub === 'list') {
        const p = values.project ? await projectByName(values.project as string) : undefined;
        const groups = await inbox.list(p ? { projectId: p.id } : {});
        const lines: string[] = [];
        for (const g of groups) {
          for (const item of g.items) {
            lines.push(
              `${item.groupId}\tr${item.revision}\t${item.type}\t${item.question}\t[${item.options.map(o => o.id).join('|')}]\tblocks ${item.impact.length}`
            );
          }
        }
        print(lines.length ? lines : 'inbox empty', groups);
        return 0;
      }
      if (sub === 'answer') {
        if (!arg) throw new UsageError('inbox answer <groupId>');
        const result = await inbox.answer(arg, {
          answer: required(values, 'answer'),
          expectedRevision: positiveInt(values, 'revision'),
          principal: { id: sessionPrincipal(), authenticated: true },
        });
        print(
          `answered ${result.answered.length} decision(s); resumed ${result.resumed.woken.length} run(s)`,
          result
        );
        return 0;
      }
      throw new UsageError('inbox list|answer');
    }

    if (command === 'decision') {
      const decisions = decisionRepository(env.db, workspaceId, { clock: env.clock });
      const line = (d: DecisionRequest) =>
        `${d.id}\t${d.status}\tv${d.decisionVersion}\t${d.type}\t${d.question}${d.answer !== undefined ? `\t=> ${d.answer}` : ''}`;
      if (sub === 'request') {
        const question = required(values, 'question');
        const type = enumValue(
          decisionTypeSchema,
          values.type as string | undefined,
          'type',
          'clarification'
        );
        const options = ((values.option as string[] | undefined) ?? []).map(o => {
          const eq = o.indexOf('=');
          if (eq <= 0 || eq === o.length - 1)
            throw new UsageError(`--option ${o}: expected id=label`);
          return { id: o.slice(0, eq), label: o.slice(eq + 1) };
        });
        const found = await taskByExternal(arg);
        await local.requestDecision(
          { source: 'local', externalId: found.task.externalId },
          {
            type,
            question,
            options,
            recommendation: (values.recommendation as string | undefined) ?? '',
            consequence: (values.consequence as string | undefined) ?? '',
          },
          (values.idem as string | undefined) ?? `cli-${newId()}`
        );
        const asked = (await decisions.list({ taskId: found.task.id })).at(-1) as DecisionRequest;
        print(`asked ${line(asked)}`, asked);
        return 0;
      }
      if (sub === 'list') {
        const status =
          values.status === undefined
            ? undefined
            : enumValue(decisionStatusSchema, values.status as string, 'status', 'open');
        const taskId = values.task
          ? (await taskByExternal(values.task as string)).task.id
          : undefined;
        const list = await decisions.list({
          ...(taskId ? { taskId } : {}),
          ...(status ? { status } : {}),
        });
        print(list.map(line), list);
        return 0;
      }
      if (sub === 'answer') {
        if (!arg) throw new UsageError('decision answer <decisionId> --answer <a> --version <n>');
        const answer = required(values, 'answer');
        const version = Number.parseInt(required(values, 'version'), 10);
        if (!Number.isInteger(version) || version < 1)
          throw new UsageError('--version must be a positive integer');
        const answered = await decisions.answer(arg, {
          answer,
          resolvedBy: (values.by as string | undefined) ?? 'local-user',
          expectedVersion: version,
        });
        print(`answered ${line(answered)}`, answered);
        return 0;
      }
      throw new UsageError('decision request|list|answer');
    }
    throw new UsageError(`unknown command ${command}`);
  } catch (error) {
    if (error instanceof FactoryError) {
      if (json) env.err(JSON.stringify(error.toRecord()));
      else env.err(`owf: ${error.code}: ${error.message}`);
      return 1;
    }
    if (
      error instanceof UsageError ||
      (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
    ) {
      env.err(`owf: ${(error as Error).message}`);
      env.err(USAGE);
      return 2;
    }
    throw error;
  }
}
