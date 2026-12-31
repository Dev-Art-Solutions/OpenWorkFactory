import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type Defect,
  type DesignGuidance,
  FactoryError,
  type GateVerdict,
  canonicalJson,
  defectSchema,
  designGuidanceSchema,
  newId,
} from '@archon/factory-contracts';
import type { ArtifactRepository, FactoryDb } from '@archon/factory-store';
import { execFileAsync } from '@archon/git';
import { z } from 'zod';
import { inheritedEnv } from './build-runner';
import { type QaPreflight, qaPreflight } from './qa-web';

/**
 * Independent visual review (roles §6.1 Designer, §6.2 step 6, gate G5). The designer checks
 * the running UI of the verified head against the approved design, and reports what does not
 * hold as structured defects for the correction loop.
 *
 * - The app is started by the project's approved visual policy (its serve command, run without
 *   a shell, minimal environment, an assigned port), never by the reviewer.
 * - OWF's own driver (`visual/visual-check.mjs`, run with Node in the project's Chromium) opens
 *   each page at each of the design's breakpoints, keeps a full-page screenshot, and measures.
 * - `judgeViews` applies the design: text contrast against the strictest contrast rule,
 *   colours outside the palette, touch targets under the floor, horizontal overflow at a
 *   breakpoint, and missing page language, alt text or control names.
 * - The reviewer is not the author: another run and another session.
 */

export const visualPolicySchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  version: z.number().int().min(1),
  serve: z.strictObject({
    argv: z.array(z.string().min(1)).min(1).max(50),
    readyPath: z.string().startsWith('/'),
    timeoutMs: z.number().int().min(1000).max(120_000),
  }),
  pages: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
        path: z.string().startsWith('/'),
      })
    )
    .min(1)
    .max(30),
});
export type VisualPolicy = z.infer<typeof visualPolicySchema>;

export function visualPolicyHash(policy: VisualPolicy): string {
  return createHash('sha256').update(canonicalJson(policy)).digest('hex');
}

export interface VisualView {
  page: string;
  path: string;
  width: number;
  screenshot: string;
  texts: { selector: string; color: string; background: string; text: string }[];
  backgrounds: string[];
  targets: { selector: string; width: number; height: number }[];
  accessibility: { selector: string; problem: string }[];
  overflow: boolean;
  scrollWidth: number;
}

export type VisualProblemKind = 'contrast' | 'palette' | 'target' | 'overflow' | 'accessibility';

export interface VisualFinding {
  kind: VisualProblemKind;
  page: string;
  width: number;
  selector: string;
  severity: 'major' | 'minor';
  /** The design rule it breaks. */
  rule: string;
  expected: string;
  actual: string;
}

function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** What in the views breaks the approved design. Each problem once per page and selector. */
export function judgeViews(guidance: DesignGuidance, views: VisualView[]): VisualFinding[] {
  const findings: VisualFinding[] = [];
  const seen = new Set<string>();
  // Overflow's `actual` names its width, so it is kept once per width; the rest once.
  const add = (f: VisualFinding) => {
    const key = `${f.kind}\0${f.page}\0${f.selector}\0${f.actual}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(f);
  };
  const palette = new Set(Object.values(guidance.tokens.color));
  const contrastRule = guidance.rules
    .filter(r => r.check?.kind === 'min-contrast')
    .sort(
      (a, b) =>
        (b.check?.kind === 'min-contrast' ? b.check.ratio : 0) -
        (a.check?.kind === 'min-contrast' ? a.check.ratio : 0)
    )[0];
  const targetRule = guidance.rules.find(r => r.check?.kind === 'min-target');
  const breakpointRule = guidance.rules.find(r => r.check?.kind === 'breakpoints');
  for (const v of views) {
    for (const t of v.texts) {
      if (contrastRule?.check?.kind === 'min-contrast') {
        const ratio = contrast(t.color, t.background);
        if (ratio < contrastRule.check.ratio)
          add({
            kind: 'contrast',
            page: v.page,
            width: v.width,
            selector: t.selector,
            severity: 'major',
            rule: contrastRule.id,
            expected: `text contrast of at least ${contrastRule.check.ratio}:1`,
            actual: `${t.color} on ${t.background} is ${ratio.toFixed(2)}:1 ("${t.text}")`,
          });
      }
      if (!palette.has(t.color))
        add({
          kind: 'palette',
          page: v.page,
          width: v.width,
          selector: t.selector,
          severity: 'minor',
          rule: 'tokens.color',
          expected: 'text colours come from the design palette',
          actual: `text colour ${t.color} is not a design token`,
        });
    }
    for (const bg of v.backgrounds)
      if (!palette.has(bg))
        add({
          kind: 'palette',
          page: v.page,
          width: v.width,
          selector: '(background)',
          severity: 'minor',
          rule: 'tokens.color',
          expected: 'background colours come from the design palette',
          actual: `background colour ${bg} is not a design token`,
        });
    if (targetRule?.check?.kind === 'min-target') {
      const floor = targetRule.check.px;
      for (const t of v.targets)
        if (t.width < floor || t.height < floor)
          add({
            kind: 'target',
            page: v.page,
            width: v.width,
            selector: t.selector,
            severity: 'major',
            rule: targetRule.id,
            expected: `touch targets of at least ${floor}x${floor}px`,
            actual: `${t.width}x${t.height}px`,
          });
    }
    if (v.overflow)
      add({
        kind: 'overflow',
        page: v.page,
        width: v.width,
        selector: 'html',
        severity: 'major',
        rule: breakpointRule?.id ?? 'responsive',
        expected: `no horizontal scrolling at ${v.width}px`,
        actual: `the page is ${v.scrollWidth}px wide at ${v.width}px`,
      });
    for (const a of v.accessibility)
      add({
        kind: 'accessibility',
        page: v.page,
        width: v.width,
        selector: a.selector,
        severity: 'major',
        rule: 'accessibility',
        expected: 'pages declare a language, images have alt text, controls have names',
        actual: a.problem,
      });
  }
  return findings;
}

export interface VisualReviewResult {
  /** G5: PASS with no major defect, FAIL with one, BLOCKED when the review could not run. */
  status: GateVerdict;
  preflight: QaPreflight;
  defects: Defect[];
  findings: VisualFinding[];
  /** Screenshot artifact ids by `<page>-<width>`. */
  screenshots: Record<string, string>;
  reason?: 'preflight_blocked' | 'app_not_ready' | 'driver_failed';
}

const DRIVER = resolve(import.meta.dir, 'visual', 'visual-check.mjs');

export function visualReviewer(
  db: FactoryDb,
  workspaceId: string,
  options: {
    artifacts: ArtifactRepository;
    executor: { name: string; version: string };
    clock?: () => Date;
    env?: Record<string, string | undefined>;
  }
) {
  const clock = options.clock ?? (() => new Date());
  const parentEnv = options.env ?? process.env;
  const save = (
    input: { projectId: string; taskId: string; runId: string },
    type: string,
    name: string,
    mime: string,
    bytes: Uint8Array
  ) =>
    options.artifacts.save({
      projectId: input.projectId,
      taskId: input.taskId,
      runId: input.runId,
      type,
      name,
      mime,
      sensitivity: 'internal',
      createdBy: options.executor.name,
      retentionPolicy: '90d',
      bytes,
    });

  return {
    async run(input: {
      projectId: string;
      taskId: string;
      runId: string;
      changeId: string;
      worktree: string;
      commit: string;
      policy: unknown;
      approvedPolicyHash: string;
      guidance: unknown;
      /** The approved design's pin (P07-06a), recorded with every defect. */
      designRef: string;
      scratchRoot: string;
      browsersPath?: string;
      reviewer: { runId: string; sessionId: string };
      author: { runId: string; sessionId: string };
    }): Promise<VisualReviewResult> {
      const policy = visualPolicySchema.parse(input.policy);
      if (visualPolicyHash(policy) !== input.approvedPolicyHash)
        throw new FactoryError(
          'policy_denied',
          `visual policy ${policy.id}@${policy.version} is not the approved one`
        );
      if (
        input.reviewer.runId === input.author.runId ||
        input.reviewer.sessionId === input.author.sessionId
      )
        throw new FactoryError(
          'policy_denied',
          'the visual review must be a separate run and session from the author'
        );
      const guidance = designGuidanceSchema.parse(input.guidance);
      const git = async (...args: string[]) =>
        (await execFileAsync('git', ['-C', input.worktree, ...args])).stdout.trim();
      if ((await git('rev-parse', 'HEAD')) !== input.commit)
        throw new FactoryError('gate_failed', `worktree is not at ${input.commit}`);
      if ((await git('status', '--porcelain')) !== '')
        throw new FactoryError('gate_failed', `worktree has changes not in ${input.commit}`);

      const preflight = await qaPreflight({
        worktree: input.worktree,
        scratchRoot: input.scratchRoot,
        browsersPath: input.browsersPath,
        env: parentEnv,
      });
      const empty = { preflight, defects: [], findings: [], screenshots: {} };
      if (preflight.status !== 'PASS')
        return { ...empty, status: 'BLOCKED', reason: 'preflight_blocked' };
      const env = { ...inheritedEnv(parentEnv), ...preflight.env };
      const widths = guidance.rules.find(r => r.check?.kind === 'breakpoints')?.check;
      const breakpoints = widths?.kind === 'breakpoints' ? widths.widths : [1280];
      const baseUrl = `http://127.0.0.1:${preflight.env.OWF_QA_PORT}`;
      const out = join(preflight.env.TMP, 'visual');
      mkdirSync(out, { recursive: true });

      const server = Bun.spawn(policy.serve.argv, {
        cwd: input.worktree,
        env,
        stdout: 'ignore',
        stderr: 'pipe',
      });
      try {
        const deadline = Date.now() + policy.serve.timeoutMs;
        let ready = false;
        while (!ready && Date.now() < deadline && server.exitCode === null) {
          ready = await fetch(baseUrl + policy.serve.readyPath)
            .then(r => r.ok)
            .catch(() => false);
          if (!ready) await Bun.sleep(100);
        }
        if (!ready) return { ...empty, status: 'BLOCKED', reason: 'app_not_ready' };

        const configPath = join(out, 'config.json');
        // The real folder: node resolves the runner's own dependencies from there, not from a link.
        const runnerPackageJson = join(
          realpathSync(join(input.worktree, 'node_modules', '@playwright', 'test')),
          'package.json'
        );
        writeFileSync(
          configPath,
          JSON.stringify({
            runnerPackageJson,
            baseUrl,
            pages: policy.pages,
            widths: breakpoints,
            outDir: out,
          })
        );
        const driver = Bun.spawn(['node', DRIVER, configPath], {
          cwd: out,
          env,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const timer = setTimeout(() => driver.kill(), 120_000);
        const [code, stderr] = await Promise.all([
          driver.exited,
          new Response(driver.stderr).text(),
        ]);
        clearTimeout(timer);
        const resultPath = join(out, 'result.json');
        if (code !== 0 || !existsSync(resultPath)) {
          await save(
            input,
            'design-review-log',
            'driver.log',
            'text/plain',
            new TextEncoder().encode(stderr)
          );
          return { ...empty, status: 'BLOCKED', reason: 'driver_failed' };
        }
        const views = (JSON.parse(readFileSync(resultPath, 'utf8')) as { views: VisualView[] })
          .views;

        const screenshots: Record<string, string> = {};
        for (const v of views) {
          const saved = await save(
            input,
            'design-screenshot',
            `${v.page}-${v.width}.png`,
            'image/png',
            readFileSync(v.screenshot)
          );
          screenshots[`${v.page}-${v.width}`] = saved.id;
        }
        const findings = judgeViews(guidance, views);
        const defects = findings.map(f =>
          defectSchema.parse({
            schemaVersion: 1,
            kind: 'defect',
            id: newId(),
            changeId: input.changeId,
            headSha: input.commit,
            source: 'design',
            severity: f.severity,
            title: `${f.kind} on ${f.page}: ${f.selector}`.slice(0, 500),
            steps: [
              `serve ${input.commit} with visual policy ${policy.id}@${policy.version}`,
              `open ${policy.pages.find(p => p.name === f.page)?.path} at ${f.width}px wide`,
              `inspect ${f.selector}`,
            ],
            expected: `${f.expected} (design rule ${f.rule})`,
            actual: f.actual,
            environment: `commit ${input.commit}; Chromium ${preflight.browser?.revision}; design ${input.designRef}`,
            evidenceRefs: [`artifact:${screenshots[`${f.page}-${f.width}`]}`],
            fingerprint: createHash('sha256')
              .update(
                `design\0${f.kind}\0${f.page}\0${f.selector}\0${f.kind === 'overflow' ? f.width : ''}`
              )
              .digest('hex'),
          })
        );
        const status: GateVerdict = defects.some(
          d => d.severity === 'major' || d.severity === 'blocker'
        )
          ? 'FAIL'
          : 'PASS';
        const report = await save(
          input,
          'design-review',
          'review.json',
          'application/json',
          new TextEncoder().encode(
            JSON.stringify({ commit: input.commit, design: input.designRef, findings }, null, 2)
          )
        );
        await db.query(
          `INSERT INTO owf_gate_results (id, workspace_id, project_id, run_id, gate_id, status,
            trusted_executor, command_ref, evidence_refs, target_commit, policy_version, timestamp)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            newId(),
            workspaceId,
            input.projectId,
            input.runId,
            'G5:visual',
            status === 'PASS' ? 'passed' : 'failed',
            `${options.executor.name}@${options.executor.version}`,
            `policy://visual/${policy.id}@${policy.version}`,
            JSON.stringify([report.id, ...Object.values(screenshots)]),
            input.commit,
            `${policy.id}@${policy.version}; design ${input.designRef}`,
            clock().toISOString(),
          ]
        );
        return { status, preflight, defects, findings, screenshots };
      } finally {
        server.kill();
        await server.exited;
      }
    },
  };
}
