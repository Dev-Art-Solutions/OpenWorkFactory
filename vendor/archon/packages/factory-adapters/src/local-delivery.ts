import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  type Artifact,
  type ArtifactAttachment,
  assertArtifactPath,
  canonicalJson,
  type DeliveryInput,
  type DeliveryPort,
  type DeliveryReceipt,
  FactoryError,
  type NotificationInput,
  type NotificationPort,
} from '@archon/factory-contracts';
import {
  type FactoryDb,
  type LocalArtifactStore,
  artifactRepository,
  deliveryRepository,
  notificationRepository,
  taskRepository,
} from '@archon/factory-store';
import { execFileAsync } from '@archon/git';
import { checkIdempotencyKey } from './idempotency';

/**
 * Local delivery: no network, no Git remote, nothing pushed.
 *
 * What is delivered is described by a manifest of the task's artifacts (id,
 * name, mime, sha256, size, sorted); its sha256 is the delivery digest. A human
 * approves a digest (`deliveryRepository.approve`); `deliver` then:
 *  - refuses a malformed digest (`validation_failed`);
 *  - recomputes the digest from the artifacts as stored now: when it differs
 *    from the one given, the content changed since it was approved
 *    (`stale_approval`);
 *  - refuses a digest nobody approved (`policy_denied`);
 *  - writes to the target, records the delivery with its approval and
 *    notifies the owner.
 *
 * Targets:
 *  - `folder:<dir>` copies the artifacts and `manifest.json` into
 *    `<dir>/<externalId>-<digest[:12]>/`, written to a temporary folder first
 *    and renamed into place;
 *  - `patch:<file>` writes the single patch artifact to a new file;
 *  - `branch:<repo>#<name>` applies the single patch artifact to the repo's
 *    HEAD and creates the local branch `<name>` at the new commit, with a
 *    temporary index, so neither the working tree nor HEAD change. It never
 *    pushes; the receipt says whether the repo has a remote at all.
 * Re-delivering the same digest to the same place returns the same location;
 * a different content already there is a `conflict`.
 */

const DIGEST = /^[0-9a-f]{64}$/;
const COMMITTER = {
  GIT_AUTHOR_NAME: 'OpenWorkFactory',
  GIT_AUTHOR_EMAIL: 'owf@localhost',
  GIT_COMMITTER_NAME: 'OpenWorkFactory',
  GIT_COMMITTER_EMAIL: 'owf@localhost',
};

export interface DeliveryManifest {
  schemaVersion: 1;
  taskId: string;
  externalId: string;
  artifacts: ArtifactAttachment[];
}

export function deliveryManifest(
  task: { id: string; externalId: string },
  artifacts: readonly (Artifact | ArtifactAttachment)[]
): { manifest: DeliveryManifest; digest: string } {
  const list = artifacts
    .map(a => ({
      artifactId: 'artifactId' in a ? a.artifactId : a.id,
      name: a.name,
      mime: a.mime,
      sha256: a.sha256,
      size: a.size,
    }))
    .sort((x, y) => x.name.localeCompare(y.name) || x.artifactId.localeCompare(y.artifactId));
  const manifest: DeliveryManifest = {
    schemaVersion: 1,
    taskId: task.id,
    externalId: task.externalId,
    artifacts: list,
  };
  return { manifest, digest: createHash('sha256').update(canonicalJson(manifest)).digest('hex') };
}

function isPatch(a: ArtifactAttachment): boolean {
  return /\.(patch|diff)$/i.test(a.name) || a.mime === 'text/x-diff' || a.mime === 'text/x-patch';
}

export class LocalDeliveryAdapter implements DeliveryPort {
  readonly type = 'local';
  private readonly deliveries;
  private readonly artifacts;
  private readonly tasks;

  constructor(
    db: FactoryDb,
    workspaceId: string,
    private readonly options: {
      store: LocalArtifactStore;
      notifier?: NotificationPort;
      /** Who is told about deliveries (default `owner`). */
      recipient?: string;
      clock?: () => Date;
    }
  ) {
    this.deliveries = deliveryRepository(db, workspaceId, { clock: options.clock });
    this.artifacts = artifactRepository(db, options.store, workspaceId, { clock: options.clock });
    this.tasks = taskRepository(db, workspaceId);
  }

  /** The manifest and digest of what `deliver` would deliver for these artifacts now. */
  async manifest(
    taskId: string,
    artifactIds?: readonly string[]
  ): Promise<{ manifest: DeliveryManifest; digest: string }> {
    const task = await this.tasks.get(taskId);
    if (!task) throw new FactoryError('not_found', `task ${taskId} not found in this workspace`);
    const stored = await this.artifacts.listByTask(taskId);
    const chosen = artifactIds ? stored.filter(a => artifactIds.includes(a.id)) : stored;
    if (artifactIds && chosen.length !== new Set(artifactIds).size) {
      throw new FactoryError('not_found', 'some artifacts are not stored for this task');
    }
    if (chosen.length === 0)
      throw new FactoryError('validation_failed', 'there is nothing to deliver for this task');
    return deliveryManifest(task.task, chosen);
  }

  async deliver(input: DeliveryInput, idem: string): Promise<DeliveryReceipt> {
    checkIdempotencyKey(idem);
    if (!DIGEST.test(input.digest)) {
      throw new FactoryError('validation_failed', 'the digest must be a sha256 hex digest');
    }
    const task = await this.tasks.get(input.taskId);
    if (!task)
      throw new FactoryError('not_found', `task ${input.taskId} not found in this workspace`);

    // The content as stored now, for exactly the artifacts named.
    const stored = new Map((await this.artifacts.listByTask(input.taskId)).map(a => [a.id, a]));
    for (const a of input.artifacts) {
      const s = stored.get(a.artifactId);
      if (!s)
        throw new FactoryError('not_found', `artifact ${a.artifactId} is not stored for this task`);
      if (s.sha256 !== a.sha256 || s.name !== a.name || s.size !== a.size || s.mime !== a.mime) {
        throw new FactoryError(
          'stale_approval',
          `artifact ${a.name} changed since it was listed`,
          false,
          {
            artifactId: a.artifactId,
          }
        );
      }
    }
    if (input.artifacts.length === 0)
      throw new FactoryError('validation_failed', 'there is nothing to deliver');
    const { manifest, digest } = deliveryManifest(task.task, input.artifacts);
    if (digest !== input.digest) {
      throw new FactoryError(
        'stale_approval',
        `the content to deliver has digest ${digest}, not the approved ${input.digest}`,
        false,
        { approved: input.digest, current: digest }
      );
    }
    const approval = await this.deliveries.findApproval(input.taskId, digest);
    if (!approval) {
      throw new FactoryError(
        'policy_denied',
        `delivering ${digest} for ${task.task.externalId} needs a human approval`,
        false,
        {
          digest,
        }
      );
    }
    const previous = await this.deliveries.byIdempotencyKey(idem);
    if (previous) {
      if (previous.digest === digest && previous.target === input.target) {
        return { deliveryId: previous.id, location: previous.location, digest };
      }
      throw new FactoryError('conflict', `idempotency key ${idem} was used for another delivery`);
    }

    const { location, detail } = await this.write(input.target, manifest, digest);
    const record = await this.deliveries.record(
      {
        taskId: input.taskId,
        target: input.target,
        digest,
        approvalId: approval.id,
        location,
        detail,
      },
      idem
    );
    if (this.options.notifier) {
      const note: NotificationInput = {
        recipient: this.options.recipient ?? 'owner',
        subject: `Delivered ${task.task.externalId}: ${task.task.title}`,
        body: `Delivered to ${location}\nDigest ${digest}\nApproved by ${approval.decidedBy} at ${approval.decidedAt}`,
        links: [],
      };
      await this.options.notifier.notify(note, `${idem}:notify`);
    }
    return { deliveryId: record.id, location, digest };
  }

  async status(deliveryId: string): Promise<'pending' | 'delivered' | 'failed'> {
    if (!(await this.deliveries.get(deliveryId)))
      throw new FactoryError('not_found', `no delivery ${deliveryId}`);
    return 'delivered';
  }

  private async write(
    target: string,
    manifest: DeliveryManifest,
    digest: string
  ): Promise<{ location: string; detail: Record<string, unknown> }> {
    const colon = target.indexOf(':');
    const kind = colon > 0 ? target.slice(0, colon) : '';
    const rest = target.slice(colon + 1);
    if (!rest) throw new FactoryError('validation_failed', `delivery target ${target} has no path`);
    if (kind === 'folder') return this.toFolder(resolve(rest), manifest, digest);
    if (kind === 'patch') return this.toPatchFile(resolve(rest), manifest);
    if (kind === 'branch') {
      const hash = rest.lastIndexOf('#');
      if (hash <= 0 || hash === rest.length - 1)
        throw new FactoryError('validation_failed', 'a branch target is branch:<repo>#<name>');
      return this.toBranch(resolve(rest.slice(0, hash)), rest.slice(hash + 1), manifest, digest);
    }
    throw new FactoryError(
      'validation_failed',
      `unknown delivery target ${target}: use folder:<dir>, patch:<file> or branch:<repo>#<name>`
    );
  }

  private async toFolder(dir: string, manifest: DeliveryManifest, digest: string) {
    // Every name is a path inside the delivery folder. An artifact stored before names
    // were checked is refused here too, before anything is written. Names are compared
    // case-insensitively (one file on such a disk), and a name may not also be a folder
    // of another name.
    const files = new Set<string>(['manifest.json']);
    const folders = new Set<string>();
    for (const a of manifest.artifacts) {
      assertArtifactPath(a.name);
      const key = a.name.toLowerCase();
      const parts = key.split('/');
      const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
      if (files.has(key) || folders.has(key) || parents.some(p => files.has(p)))
        throw new FactoryError(
          'validation_failed',
          `artifact name ${JSON.stringify(a.name)} collides with another file or folder in this delivery`
        );
      files.add(key);
      for (const p of parents) folders.add(p);
    }
    const dest = join(dir, `${manifest.externalId}-${digest.slice(0, 12)}`);
    const manifestText = `${JSON.stringify({ ...manifest, digest }, null, 2)}\n`;
    if (existsSync(dest)) {
      const there = existsSync(join(dest, 'manifest.json'))
        ? readFileSync(join(dest, 'manifest.json'), 'utf8')
        : '';
      if (there === manifestText) return { location: `folder:${dest}`, detail: { reused: true } };
      throw new FactoryError('conflict', `${dest} already holds other content`);
    }
    mkdirSync(dir, { recursive: true });
    const temp = `${dest}.tmp-${randomUUID()}`;
    mkdirSync(temp);
    try {
      for (const a of manifest.artifacts) {
        // read() verifies the bytes against the digest recorded at write time.
        const file = join(temp, ...a.name.split('/'));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, await this.artifacts.read(a.artifactId), { flag: 'wx' });
      }
      writeFileSync(join(temp, 'manifest.json'), manifestText, { flag: 'wx' });
      renameSync(temp, dest);
    } catch (error) {
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    return { location: `folder:${dest}`, detail: { files: manifest.artifacts.length + 1 } };
  }

  private patchOf(manifest: DeliveryManifest): ArtifactAttachment {
    const patches = manifest.artifacts.filter(isPatch);
    if (manifest.artifacts.length !== 1 || patches.length !== 1) {
      throw new FactoryError(
        'validation_failed',
        'patch and branch delivery take exactly one patch artifact (*.patch, *.diff or text/x-diff)'
      );
    }
    return patches[0] as ArtifactAttachment;
  }

  private async toPatchFile(file: string, manifest: DeliveryManifest) {
    const patch = this.patchOf(manifest);
    const bytes = await this.artifacts.read(patch.artifactId);
    if (existsSync(file)) {
      const there = createHash('sha256').update(readFileSync(file)).digest('hex');
      if (there === patch.sha256) return { location: `patch:${file}`, detail: { reused: true } };
      throw new FactoryError('conflict', `${file} already exists with other content`);
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { flag: 'wx' });
    return { location: `patch:${file}`, detail: { bytes: bytes.length } };
  }

  private async toBranch(repo: string, name: string, manifest: DeliveryManifest, digest: string) {
    const patch = this.patchOf(manifest);
    const git = (args: string[], env?: Record<string, string>) =>
      execFileAsync('git', args, {
        cwd: repo,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
    try {
      await git(['rev-parse', '--git-dir']);
    } catch {
      throw new FactoryError('validation_failed', `${repo} is not a Git repository`);
    }
    try {
      await git(['check-ref-format', '--branch', name]);
    } catch {
      throw new FactoryError('validation_failed', `${name} is not a valid branch name`);
    }
    const trailer = `OWF-Delivery-Digest: ${digest}`;
    const remotes = (await git(['remote'])).stdout.split('\n').filter(Boolean);
    const remote = remotes.length > 0 ? remotes.join(',') : 'none';
    const ref = `refs/heads/${name}`;
    const existing = await git(['rev-parse', '--verify', '--quiet', ref]).then(
      r => r.stdout.trim(),
      () => ''
    );
    if (existing) {
      const message = (await git(['log', '-1', '--format=%B', existing])).stdout;
      if (message.includes(trailer))
        return {
          location: `branch:${name}@${existing}`,
          detail: { reused: true, remote, pushed: false },
        };
      throw new FactoryError('conflict', `branch ${name} already exists with other content`);
    }
    const head = (await git(['rev-parse', '--verify', 'HEAD'])).stdout.trim();
    const scratch = join(tmpdir(), `owf-deliver-${randomUUID()}`);
    mkdirSync(scratch);
    try {
      const patchFile = join(scratch, 'delivery.patch');
      writeFileSync(patchFile, await this.artifacts.read(patch.artifactId));
      const index = { GIT_INDEX_FILE: join(scratch, 'index') };
      await git(['read-tree', head], index);
      try {
        await git(['apply', '--cached', '--whitespace=nowarn', patchFile], index);
      } catch (error) {
        throw new FactoryError(
          'validation_failed',
          `the patch does not apply to ${head.slice(0, 12)}: ${String((error as Error).message).split('\n')[0]}`
        );
      }
      const tree = (await git(['write-tree'], index)).stdout.trim();
      const message = `Deliver ${manifest.externalId}\n\n${trailer}\nOWF-Task: ${manifest.taskId}\n`;
      const commit = (
        await execFileAsync('git', ['commit-tree', tree, '-p', head, '-F', '-'], {
          cwd: repo,
          env: { ...process.env, ...COMMITTER },
          input: message,
        })
      ).stdout.trim();
      // Create only: an empty old value fails if the branch appeared meanwhile.
      await git(['update-ref', ref, commit, '']);
      return {
        location: `branch:${name}@${commit}`,
        detail: { base: head, commit, remote, pushed: false },
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

/** Notifications kept in the OWF store, for the owner to read (`owf notifications`). */
export class LocalNotificationAdapter implements NotificationPort {
  readonly type = 'local';
  private readonly repo;

  constructor(db: FactoryDb, workspaceId: string, options: { clock?: () => Date } = {}) {
    this.repo = notificationRepository(db, workspaceId, options);
  }

  async notify(input: NotificationInput, idem: string): Promise<{ notificationId: string }> {
    checkIdempotencyKey(idem);
    const stored = await this.repo.create({ channel: 'local', ...input }, idem);
    return { notificationId: stored.id };
  }
}
