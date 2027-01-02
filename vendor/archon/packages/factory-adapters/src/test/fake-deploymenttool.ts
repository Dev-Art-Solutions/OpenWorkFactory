import contract from './fixtures/deploymenttool-mcp-contract.json';

/**
 * Test-only: DeploymentTool's MCP endpoint in memory, held to the contract pinned in
 * `fixtures/deploymenttool-mcp-contract.json` (tool list per role, input patterns, result
 * fields, stateless JSON-RPC with text results). Tokens map to roles; a deployment moves
 * through the statuses only when the test says so.
 */

export const OPERATOR_TOKEN = `dtm_${'o'.repeat(43)}`;
export const VIEWER_TOKEN = `dtm_${'v'.repeat(43)}`;
export const SITE = 'a1'.repeat(12);
export const OTHER_SITE = 'b2'.repeat(12);

type Status = 'pending' | 'running' | 'success' | 'failed';

export interface FakeDeploymentTool {
  fetch: typeof fetch;
  /** Every tools/call, in order. */
  calls: { name: string; args: Record<string, unknown> }[];
  deployments: Map<
    string,
    { siteId: string; commit?: string; branch: string; status: Status; rolledBack?: boolean }
  >;
  site: {
    commits: string[];
    branches: string[];
    workerStatus: string;
    provisioning: boolean;
    rollbackOnFailure: boolean;
  };
  set(id: string, status: Status, rolledBack?: boolean): void;
  /** The next deploy_site is queued, then the connection drops before the answer. */
  loseNextAnswer(): void;
}

const patterns = {
  siteId: /^[a-f0-9]{24}$/,
  gitRef: new RegExp(contract.tools.deploy_site.inputSchema.properties.branch.pattern),
  commit: new RegExp(contract.tools.deploy_site.inputSchema.properties.commit.pattern),
  id: new RegExp(contract.tools.get_deployment.inputSchema.properties.id.pattern),
};

export function fakeDeploymentTool(): FakeDeploymentTool {
  const calls: FakeDeploymentTool['calls'] = [];
  const deployments: FakeDeploymentTool['deployments'] = new Map();
  const site = {
    commits: [] as string[],
    branches: ['main', 'release'],
    workerStatus: 'online',
    provisioning: false,
    rollbackOnFailure: true,
  };
  let lose = false;
  let seq = 0;

  const text = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const refuse = (message: string) => ({
    content: [{ type: 'text', text: message }],
    isError: true,
  });

  function tool(role: 'operator' | 'viewer', name: string, args: Record<string, unknown>) {
    if (!(contract.roles[role] as string[]).includes(name)) return undefined;
    const siteId = String(args.siteId ?? args.id ?? '');
    switch (name) {
      case 'get_site_health':
        if (!patterns.siteId.test(siteId))
          return refuse('The operation failed validation or storage');
        if (siteId !== SITE) return refuse('Site not found');
        return text({
          siteId,
          name: 'shop.example.test',
          iisState: 'Started',
          workerStatus: site.workerStatus,
          provisioning: site.provisioning,
        });
      case 'get_site_pipeline':
        if (siteId !== SITE) return refuse('Site not found');
        return text({
          site: 'shop.example.test',
          file: 'shop.json',
          repository: 'https://git.example.test/shop.git',
          defaultBranch: 'main',
          branches: site.branches,
          steps: ['install', 'build'],
          verify: ['smoke'],
          migrate: [],
          services: [],
          health: 'https://shop.example.test/healthz',
          rollbackOnFailure: site.rollbackOnFailure,
        });
      case 'list_site_commits': {
        if (siteId !== SITE) return refuse('Site not found');
        const branch = String(args.branch ?? 'main');
        const branches = site.branches.map(b => ({
          name: b,
          sha: site.commits[0] ?? '0'.repeat(40),
          date: '2027-01-01T00:00:00Z',
        }));
        const commits = site.branches.includes(branch)
          ? site.commits
              .slice(0, 30)
              .map(sha => ({ sha, author: 'dev', date: '2027-01-01T00:00:00Z', subject: 'change' }))
          : [];
        return text({ defaultBranch: 'main', branch, branches, commits });
      }
      case 'deploy_site': {
        if (
          !patterns.siteId.test(siteId) ||
          (args.commit !== undefined && !patterns.commit.test(String(args.commit)))
        )
          return refuse('The operation failed validation or storage');
        if (args.branch !== undefined && !patterns.gitRef.test(String(args.branch)))
          return refuse('The operation failed validation or storage');
        if (siteId !== SITE) return refuse('Site not found');
        const branch = String(args.branch ?? 'main');
        if (!site.branches.includes(branch))
          return refuse(`Branch ${branch} is not allowed by the site's pipeline`);
        const id = (++seq).toString(16).padStart(24, 'd');
        const commit = args.commit === undefined ? undefined : String(args.commit);
        deployments.set(id, { siteId, commit, branch, status: 'pending' });
        return text({
          _id: id,
          site: siteId,
          siteName: 'shop.example.test',
          gitRef: `${branch}@${(commit ?? '').slice(0, 12)}`,
          status: 'pending',
          pipeline: 'shop.json',
          branch,
          commit,
        });
      }
      case 'get_deployment': {
        const id = String(args.id);
        if (!patterns.id.test(id)) return refuse('The operation failed validation or storage');
        const d = deployments.get(id);
        if (!d) return refuse('Deployment not found');
        return text({
          _id: id,
          status: d.status,
          stage: d.status === 'success' ? 'done' : 'build',
          rolledBack: d.rolledBack,
          logs: ['…'],
          logCount: 1,
        });
      }
    }
    return refuse(`no handler for ${name}`);
  }

  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization');
    const role =
      auth === `Bearer ${OPERATOR_TOKEN}`
        ? 'operator'
        : auth === `Bearer ${VIEWER_TOKEN}`
          ? 'viewer'
          : undefined;
    if (!role)
      return new Response(JSON.stringify({ error: 'Invalid or expired MCP connection' }), {
        status: 401,
      });
    const rpc = JSON.parse(String(init?.body)) as {
      id: number;
      method: string;
      params: { name?: string; arguments?: Record<string, unknown> };
    };
    const reply = (result: unknown) =>
      new Response(JSON.stringify({ result, jsonrpc: '2.0', id: rpc.id }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (rpc.method === 'tools/list')
      return reply({ tools: (contract.roles[role] as string[]).map(name => ({ name })) });
    if (rpc.method !== 'tools/call')
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601 } }));
    const name = String(rpc.params.name);
    const args = rpc.params.arguments ?? {};
    calls.push({ name, args });
    const result = tool(role, name, args);
    if (!result)
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32602, message: `Tool ${name} not found` },
        })
      );
    if (name === 'deploy_site' && lose) {
      lose = false;
      throw new TypeError('fetch failed: socket hang up');
    }
    return reply(result);
  }) as typeof fetch;

  return {
    fetch: fetchFn,
    calls,
    deployments,
    site,
    set(id, status, rolledBack) {
      const d = deployments.get(id);
      if (!d) throw new Error(`no deployment ${id}`);
      d.status = status;
      d.rolledBack = rolledBack;
    },
    loseNextAnswer() {
      lose = true;
    },
  };
}
