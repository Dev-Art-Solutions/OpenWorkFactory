import { describe, expect, test } from 'bun:test';
import {
  FORGE_OPERATION_PERMISSION,
  GIT_PUSH,
  envSecretResolver,
  forgeAccess,
  forgeAccessPolicySchema,
  upstreamForgeOperations,
} from './index';

const REPO = { host: 'github.com', path: 'acme/web' };
const ENV = {
  OWF_GH_READ: 'read-token',
  OWF_GH_PUSH: 'push-token',
  OWF_GH_COMMENT: 'comment-token',
  OWF_GH_MERGE: 'merge-token',
};

const policy = {
  id: 'acme-forge',
  version: 1,
  repositories: [
    {
      ...REPO,
      credentials: {
        read: 'env:OWF_GH_READ',
        push: 'env:OWF_GH_PUSH',
        comment: 'env:OWF_GH_COMMENT',
        merge: 'env:OWF_GH_MERGE',
      },
      roles: {
        developer: ['read', 'push'],
        pr_reviewer: ['read', 'comment'],
        release_manager: ['read', 'merge'],
      },
    },
  ],
};

const access = () => forgeAccess(policy, { secrets: envSecretResolver(ENV) });
const developer = { roleId: 'developer', runId: 'run-dev', sessionId: 'sess-dev' };
const reviewer = { roleId: 'pr_reviewer', runId: 'run-review', sessionId: 'sess-review' };
const releaser = {
  roleId: 'release_manager',
  runId: 'run-release',
  sessionId: 'sess-release',
  principal: 'user:owner',
};

const denied = async (promise: Promise<unknown>, message: string) =>
  expect(promise).rejects.toMatchObject({
    code: 'policy_denied',
    message: expect.stringContaining(message),
  });

describe('forge access', () => {
  test('the operations are the upstream forge contract, plus git.push', () => {
    const upstream = new Set(upstreamForgeOperations());
    expect(upstream.has('pr.merge')).toBe(true);
    expect(upstream.has('checks.state')).toBe(true);
    expect(FORGE_OPERATION_PERMISSION['checks.state']).toBe('read');
    for (const op of Object.keys(FORGE_OPERATION_PERMISSION))
      if (op !== GIT_PUSH) expect(upstream.has(op)).toBe(true);
    expect(upstream.has(GIT_PUSH)).toBe(false);
  });

  test('each permission gets its own credential, and only the role that holds it', async () => {
    const a = access();
    expect(await a.authorize({ actor: developer, repo: REPO, op: 'pr.view' })).toMatchObject({
      permission: 'read',
      secretRef: 'env:OWF_GH_READ',
      credential: 'read-token',
    });
    expect(await a.authorize({ actor: developer, repo: REPO, op: GIT_PUSH })).toMatchObject({
      permission: 'push',
      credential: 'push-token',
    });
    expect(await a.authorize({ actor: developer, repo: REPO, op: 'pr.create' })).toMatchObject({
      permission: 'push',
      credential: 'push-token',
    });
    expect(
      await a.authorize({ actor: reviewer, repo: REPO, op: 'pr.review.submit' })
    ).toMatchObject({
      permission: 'comment',
      credential: 'comment-token',
    });
    expect(
      await a.authorize({ actor: releaser, repo: REPO, op: 'pr.merge', author: developer })
    ).toMatchObject({
      permission: 'merge',
      credential: 'merge-token',
      repo: 'github.com/acme/web',
    });
    // The reviewer may comment but not push; the developer may push but not comment or merge.
    await denied(
      a.authorize({ actor: reviewer, repo: REPO, op: 'pr.create' }),
      'does not hold push'
    );
    await denied(
      a.authorize({ actor: developer, repo: REPO, op: 'comment.upsert' }),
      'does not hold comment'
    );
    await denied(
      a.authorize({ actor: developer, repo: REPO, op: 'pr.merge', author: reviewer }),
      'does not hold merge'
    );
    await denied(
      a.authorize({ actor: { roleId: 'qa' }, repo: REPO, op: 'pr.view' }),
      'does not hold read'
    );
  });

  test('self-merge is denied: the author by role, run, session or principal', async () => {
    const a = access();
    await denied(
      a.authorize({
        actor: releaser,
        repo: REPO,
        op: 'pr.merge',
        author: { roleId: 'release_manager', runId: 'another-run' },
      }),
      'may not merge it'
    );
    await denied(
      a.authorize({
        actor: releaser,
        repo: REPO,
        op: 'pr.merge',
        author: { roleId: 'developer', runId: 'run-release' },
      }),
      'may not merge it'
    );
    await denied(
      a.authorize({
        actor: releaser,
        repo: REPO,
        op: 'pr.merge',
        author: { roleId: 'developer', sessionId: 'sess-release' },
      }),
      'may not merge it'
    );
    await denied(
      a.authorize({
        actor: releaser,
        repo: REPO,
        op: 'pr.merge',
        author: { roleId: 'developer', principal: 'user:owner' },
      }),
      'may not merge it'
    );
    await denied(a.authorize({ actor: releaser, repo: REPO, op: 'pr.merge' }), 'names the author');
  });

  test('a role may not both push and merge, so the writer never holds the merge token', () => {
    const both = structuredClone(policy);
    both.repositories[0].roles.developer = ['read', 'push', 'merge'];
    expect(() => forgeAccessPolicySchema.parse(both)).toThrow('may not both push and merge');
  });

  test('only allowlisted repositories, only known operations', async () => {
    const a = access();
    await denied(
      a.authorize({
        actor: developer,
        repo: { host: 'github.com', path: 'acme/other' },
        op: 'pr.view',
      }),
      'not an allowlisted'
    );
    await denied(
      a.authorize({
        actor: developer,
        repo: { host: 'gitlab.com', path: 'acme/web' },
        op: 'pr.view',
      }),
      'not an allowlisted'
    );
    // Case does not let a repository past the list, nor keep a listed one out.
    expect(
      (
        await a.authorize({
          actor: developer,
          repo: { host: 'GitHub.com', path: 'ACME/web' },
          op: 'pr.view',
        })
      ).repo
    ).toBe('github.com/acme/web');
    // Upstream operations the factory does not perform, and names that are not operations.
    for (const op of [
      'workitem.close',
      'checks.rerun',
      'repo.label.ensure',
      'attachment.put',
      'admin.delete',
      'constructor',
      '__proto__',
    ])
      await denied(a.authorize({ actor: developer, repo: REPO, op }), 'not a forge operation');
    await denied(
      a.authorize({ actor: { roleId: 'toString' }, repo: REPO, op: 'pr.view' }),
      'does not hold read'
    );
  });

  test('credentials are references, one per permission, never values', () => {
    const shared = structuredClone(policy);
    shared.repositories[0].credentials.merge = 'env:OWF_GH_PUSH';
    expect(() => forgeAccessPolicySchema.parse(shared)).toThrow('its own secret reference');
    const pasted = structuredClone(policy);
    pasted.repositories[0].credentials.read = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    expect(() => forgeAccessPolicySchema.parse(pasted)).toThrow('env:NAME or secret://');
    const twice = structuredClone(policy);
    twice.repositories.push(structuredClone({ ...policy.repositories[0], path: 'ACME/WEB' }));
    expect(() => forgeAccessPolicySchema.parse(twice)).toThrow('listed twice');
  });

  test('a missing secret refuses the operation rather than running it without a credential', async () => {
    const a = forgeAccess(policy, { secrets: envSecretResolver({ ...ENV, OWF_GH_MERGE: '' }) });
    await expect(
      a.authorize({ actor: releaser, repo: REPO, op: 'pr.merge', author: developer })
    ).rejects.toHaveProperty('code');
    expect((await a.authorize({ actor: developer, repo: REPO, op: 'pr.view' })).credential).toBe(
      'read-token'
    );
  });
});
