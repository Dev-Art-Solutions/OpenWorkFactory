import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { LocalTaskSource } from '@archon/factory-adapters';
import {
  FactoryError,
  type Project,
  type Task,
  newId,
  prioritySchema,
  riskSchema,
  taskStatusSchema,
  taskTypeSchema,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  claimService,
  createWorkspace,
  getWorkspace,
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
}

export const FACTORY_COMMANDS = ['init', 'project', 'task', 'epic'] as const;

const USAGE = `Usage: owf <command> [options] [--json]

  owf init [--name <workspace>]                     create the local workspace (once per OWF home)
  owf project create --name <n> [--kind code|content] [--source-ref <ref>]
  owf project list
  owf project get <name>
  owf task create --project <name> --title <t> [--type feature] [--priority p2] [--risk low]
                  [--criterion <text>]... [--depends-on <externalId>]... [--ready] [--idem <key>]
  owf task list --project <name> [--status <S>]
  owf task get <externalId>
  owf task claim <externalId> --owner <worker> [--lease-ms 600000]
  owf task update <externalId> --version <n> [--title <t>] [--priority <p>] [--risk <r>] [--status <S>]
  owf epic create --project <name> --title <t> [...task create options]
  owf epic add <epicExternalId> --title <t> [--type feature] [--priority p2] [--risk low]
  owf epic children <epicExternalId>`;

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
      },
    });
    const [command, sub, arg] = positionals;
    const now = () => (env.clock ?? (() => new Date()))();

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
      throw new UsageError('project create|list|get');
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
      throw new UsageError('task create|list|get|claim|update');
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
