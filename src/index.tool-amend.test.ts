import { beforeAll, describe, it, expect } from '@jest/globals';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { appendToHookBuffer } from './storage/hook-buffer.js';
import { SessionStore } from './storage/session-store.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('a call whose outcome is amended after it was counted', () => {
  const dist = resolve(__dirname, '..', 'dist');

  beforeAll(() => {
    if (!existsSync(join(dist, 'index.js'))) {
      execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
    }
  }, 120_000);

  it.each([['--stdio'], ['--local']])(
    'saves the final outcome in the timeline and the quality signals (%s)',
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'nr-tool-amend-'));
      const home = join(root, 'home');
      const store = join(root, 'store');
      const sid = randomUUID();
      const projects = join(home, '.claude', 'projects', '-tmp-tool-amend');
      mkdirSync(projects, { recursive: true });
      mkdirSync(store, { recursive: true });
      mkdirSync(join(root, 'job'), { recursive: true });
      writeFileSync(
        join(root, 'job', 'state.json'),
        JSON.stringify({ linkScanPath: join(projects, `${sid}.jsonl`) }),
      );
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEW_RELIC_AI_MCP_STORAGE_PATH: store,
        DOTENV_CONFIG_PATH: join(root, '.env'),
        NR_AI_MODE: 'local',
        NR_AI_DASHBOARD_PORT: '0',
        NR_AI_SESSION_PERSIST_INTERVAL_MS: '200',
        CLAUDECODE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_JOB_DIR: join(root, 'job'),
      };
      const hook = (event: string, toolUseId: string, tool: string, extra: object) => {
        const input =
          tool === 'Bash'
            ? { command: 'npm test' }
            : { file_path: '/tmp/tool-amend/a.ts', old_string: 'a', new_string: 'b' };
        const r = spawnSync(process.execPath, [join(dist, 'hooks', 'collector-script.js')], {
          input: JSON.stringify({
            hook_event_name: event,
            session_id: sid,
            tool_name: tool,
            tool_input: input,
            tool_use_id: toolUseId,
            cwd: '/tmp/tool-amend',
            permission_mode: 'default',
            ...extra,
          }),
          env,
        });
        expect(r.status).toBe(0);
      };
      const failure = { error: 'Command exited with non-zero status code 1', is_interrupt: false };
      const success = { tool_response: { success: true, stdout: '', exit_code: 0 } };

      const child = spawn(process.execPath, [join(dist, 'index.js'), mode], {
        env,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      const exited = new Promise((r) => child.once('exit', r));
      try {
        if (mode === '--stdio') {
          child.stdin.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2025-06-18',
                capabilities: {},
                clientInfo: { name: 'tool-amend-test', version: '1' },
              },
            }) + '\n',
          );
        }
        await sleep(4000);
        for (const tool of ['Bash', 'Edit']) {
          const id = `toolu_${tool}_${sid}`;
          hook('PreToolUse', id, tool, {});
          hook('PostToolUse', id, tool, success);
        }
        await sleep(1500);
        for (const tool of ['Bash', 'Edit', 'Bash']) {
          hook('PostToolUseFailure', `toolu_${tool}_${sid}`, tool, failure);
        }
        await sleep(1500);
      } finally {
        child.kill('SIGTERM');
        await exited;
      }

      try {
        const saved = new SessionStore({ storagePath: store }).loadSession(sid);
        expect({
          toolCallCount: saved?.toolCallCount,
          timeline: saved?.timeline?.map((e) => [e.toolName, e.success]),
          quality: saved?.qualityProxy,
        }).toEqual({
          toolCallCount: 2,
          timeline: [
            ['Bash', false],
            ['Edit', false],
          ],
          quality: {
            totalSignals: 2,
            diffApplyCleanCount: 0,
            diffFailCount: 1,
            testPassCount: 0,
            testFailCount: 1,
            backtrackCount: 0,
            selfCorrectionCount: 0,
          },
        });
        if (mode === '--stdio') {
          expect([saved?.testRunCount, saved?.testPassCount]).toEqual([1, 0]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

const freePort = (): Promise<number> =>
  new Promise((res) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => res(port));
    });
  });

describe('a stdio engine after counted calls are amended', () => {
  const dist = resolve(__dirname, '..', 'dist');

  beforeAll(() => {
    if (!existsSync(join(dist, 'index.js'))) {
      execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
    }
  }, 120_000);

  it.each([
    ['a session known at launch', true],
    ['a session adopted after launch', false],
  ])(
    'reports the final outcomes in its MCP tools, local alerts and homelab posts (%s)',
    async (_label, knownAtLaunch) => {
      const root = mkdtempSync(join(tmpdir(), 'nr-tool-amend-mcp-'));
      const forwarded: Array<[string, boolean]> = [];
      const homelab = createHttpServer((req, res) => {
        let body = '';
        req.on('data', (chunk: Buffer) => (body += chunk.toString()));
        req.on('end', () => {
          const { records } = JSON.parse(body) as {
            records: Array<{ toolUseId: string; success: boolean }>;
          };
          for (const r of records) forwarded.push([r.toolUseId.split('_')[1]!, r.success]);
          res.end('{}');
        });
      });
      await new Promise<void>((r) => homelab.listen(0, '127.0.0.1', r));
      const homelabPort = (homelab.address() as AddressInfo).port;
      const home = join(root, 'home');
      const store = join(root, 'store');
      const sid = randomUUID();
      const port = await freePort();
      const projects = join(home, '.claude', 'projects', '-tmp-tool-amend');
      mkdirSync(projects, { recursive: true });
      mkdirSync(join(store, 'alerts'), { recursive: true });
      mkdirSync(join(root, 'job'), { recursive: true });
      writeFileSync(
        join(root, 'job', 'state.json'),
        JSON.stringify({ linkScanPath: join(projects, `${sid}.jsonl`) }),
      );
      writeFileSync(
        join(store, 'alerts', 'rules.json'),
        JSON.stringify([
          {
            id: 'edit-failures',
            name: 'Edit failures',
            type: 'tool.failure',
            severity: 'warning',
            enabled: true,
            threshold: 50,
            operator: 'above',
            deduplicateSeconds: 0,
            channels: ['banner'],
            windowSeconds: 300,
            tool: 'Edit',
          },
        ]),
      );
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEW_RELIC_AI_MCP_STORAGE_PATH: store,
        DOTENV_CONFIG_PATH: join(root, '.env'),
        NR_AI_MODE: 'local',
        NR_AI_DASHBOARD_PORT: String(port),
        NR_AI_ALERTS_INTERVAL_SECONDS: '5',
        NEW_RELIC_AI_HOMELAB_URL: `http://127.0.0.1:${homelabPort}`,
        NEW_RELIC_AI_HOMELAB_TOKEN: 'tool-amend-test',
        CLAUDECODE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
      };
      if (knownAtLaunch) env.CLAUDE_JOB_DIR = join(root, 'job');
      const hook = (event: string, n: number, tool: string, input: object, extra: object) => {
        const r = spawnSync(process.execPath, [join(dist, 'hooks', 'collector-script.js')], {
          input: JSON.stringify({
            hook_event_name: event,
            session_id: sid,
            tool_name: tool,
            tool_input: input,
            tool_use_id: `toolu_${n}_${sid}`,
            cwd: '/tmp/tool-amend',
            permission_mode: 'default',
            ...extra,
          }),
          env,
        });
        expect(r.status).toBe(0);
      };
      // The collector's breadcrumbs could make the engine adopt the other session,
      // so its events go straight into its buffer.
      const other = randomUUID();
      const otherEvent = (event: object) =>
        appendToHookBuffer(
          join(store, `buffer-${other}.jsonl`),
          JSON.stringify({
            tool: 'Bash',
            sessionId: other,
            toolUseId: `toolu_9_${other}`,
            timestamp: Date.now(),
            ...event,
          }) + '\n',
        );
      const failure = { error: 'Command exited with non-zero status code 1', is_interrupt: false };
      const success = { tool_response: { success: true, stdout: '', exit_code: 0 } };
      const edit = { file_path: '/tmp/tool-amend/a.ts', old_string: 'a', new_string: 'b' };

      const child = spawn(process.execPath, [join(dist, 'index.js'), '--stdio'], {
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      const exited = new Promise((r) => child.once('exit', r));
      let saved: ReturnType<SessionStore['loadSession']> = null;
      let otherSaved: ReturnType<SessionStore['loadSession']> = null;
      let nextId = 1;
      let buffered = '';
      const waiting = new Map<number, (text: string) => void>();
      child.stdout.on('data', (chunk: Buffer) => {
        buffered += chunk.toString();
        for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
          const msg = JSON.parse(buffered.slice(0, nl)) as {
            id?: number;
            result?: { content?: Array<{ text?: string }> };
          };
          buffered = buffered.slice(nl + 1);
          if (msg.id !== undefined) waiting.get(msg.id)?.(msg.result?.content?.[0]?.text ?? '');
        }
      });
      const call = (method: string, params: unknown) =>
        new Promise<string>((res) => {
          const id = nextId++;
          waiting.set(id, res);
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
      const tool = async <T>(name: string): Promise<T> =>
        JSON.parse(await call('tools/call', { name, arguments: {} })) as T;
      type Turns = {
        recentTurns?: Array<{ toolCalls: Array<{ toolName: string; success: boolean }> }>;
      };
      const outcomes = async () =>
        ((await tool<Turns>('nr_observe_get_turn_analysis')).recentTurns ?? []).flatMap((t) =>
          t.toolCalls.map((c) => [c.toolName, c.success]),
        );
      const firing = async () => {
        const res = await fetch(`http://127.0.0.1:${port}/api/alerts/recent`).catch(() => null);
        const alerts = (res?.ok ? await res.json() : []) as Array<{ state: string; value: number }>;
        return alerts.filter((a) => a.state === 'firing').map((a) => a.value);
      };
      try {
        await call('initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'tool-amend-mcp-test', version: '1' },
        });
        await sleep(4000);
        hook('PreToolUse', 1, 'Bash', { command: 'cargo build' }, {});
        hook('PostToolUseFailure', 1, 'Bash', { command: 'cargo build' }, failure);
        hook('PreToolUse', 2, 'Bash', { command: 'npm test' }, {});
        hook('PostToolUse', 2, 'Bash', { command: 'npm test' }, success);
        hook('PostToolUseFailure', 2, 'Bash', { command: 'npm test' }, failure);
        hook('PreToolUse', 3, 'Edit', edit, {});
        hook('PostToolUse', 3, 'Edit', edit, success);
        hook('PostToolUseFailure', 3, 'Edit', edit, failure);
        hook('PreToolUse', 4, 'Bash', { command: 'go vet' }, {});
        hook('PostToolUseFailure', 4, 'Bash', { command: 'go vet' }, failure);
        if (!knownAtLaunch) {
          otherEvent({ mode: 'pre', toolInput: { command: 'make lint' } });
          otherEvent({ mode: 'post', success: true });
          otherEvent({ mode: 'post', success: false, error: 'exit 1', isInterrupt: false });
        }

        const deadline = Date.now() + 20_000;
        let seen = await outcomes();
        while (seen.length < 4 && Date.now() < deadline) {
          await sleep(250);
          seen = await outcomes();
        }
        let fired = await firing();
        while (fired.length === 0 && Date.now() < deadline) {
          await sleep(500);
          fired = await firing();
        }
        const tree = await tool<{ totalBranches: number; successRate: number | null }>(
          'nr_observe_get_decision_tree',
        );
        const retries = await tool<{ alerts: Array<{ toolName: string; occurrences: number }> }>(
          'nr_observe_get_retry_alerts',
        );
        expect({
          seen,
          tree: [tree.totalBranches, tree.successRate],
          retries: retries.alerts.map((a) => [a.toolName, a.occurrences]),
          fired,
        }).toEqual({
          seen: [
            ['Bash', false],
            ['Bash', false],
            ['Edit', false],
            ['Bash', false],
          ],
          tree: [3, 0],
          retries: [['Bash', 3]],
          fired: [100],
        });
      } finally {
        child.kill('SIGTERM');
        await exited;
        homelab.close();
        saved = new SessionStore({ storagePath: store }).loadSession(sid);
        otherSaved = new SessionStore({ storagePath: store }).loadSession(other);
        rmSync(root, { recursive: true, force: true });
      }
      expect({
        diffs: [saved?.qualityProxy?.diffApplyCleanCount, saved?.qualityProxy?.diffFailCount],
        tests: [saved?.testRunCount, saved?.testPassCount],
      }).toEqual({ diffs: [0, 1], tests: [1, 0] });
      // A pending engine saves the other session it followed with its final outcome.
      expect(otherSaved?.timeline?.map((e) => [e.toolName, e.success])).toEqual(
        knownAtLaunch ? undefined : [['Bash', false]],
      );
      // Each amend reaches the forwarder once, after the call it amends.
      expect(forwarded).toEqual([
        ['1', false],
        ['2', true],
        ['2', false],
        ['3', true],
        ['3', false],
        ['4', false],
      ]);
    },
    60_000,
  );
});

const CAPTURE_FETCH = `
import { appendFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
globalThis.fetch = async (url, init = {}) => {
  let body = null;
  try { body = JSON.parse(gunzipSync(Buffer.from(init.body)).toString()); } catch {}
  appendFileSync(process.env.CAPTURE_FILE, JSON.stringify({ url: String(url), body }) + '\\n');
  return new Response('{}', { status: 202 });
};
`;

/** The last value the Metric API received for each `ai.git.*` gauge. */
function lastGitGauges(captureFile: string): Record<string, number> {
  const last: Record<string, number> = {};
  if (!existsSync(captureFile)) return last;
  for (const line of readFileSync(captureFile, 'utf8').split('\n')) {
    if (!line) continue;
    const { url, body } = JSON.parse(line) as { url: string; body: unknown };
    if (!url.includes('/metric/v1') || !Array.isArray(body)) continue;
    for (const group of body as Array<{ metrics: Array<{ name: string; value: unknown }> }>) {
      for (const m of group.metrics) {
        if (!m.name.startsWith('ai.git.')) continue;
        last[m.name] = typeof m.value === 'number' ? m.value : (m.value as { sum: number }).sum;
      }
    }
  }
  return last;
}

describe('git efficiency after counted git calls are amended', () => {
  const dist = resolve(__dirname, '..', 'dist');

  beforeAll(() => {
    if (!existsSync(join(dist, 'index.js'))) {
      execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
    }
  }, 120_000);

  it('counts each git call with its final outcome in the MCP report and the ai.git gauges', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nr-git-amend-'));
    const home = join(root, 'home');
    const store = join(root, 'store');
    const repo = join(root, 'repo');
    const sid = randomUUID();
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    mkdirSync(store, { recursive: true });
    mkdirSync(join(root, 'job'), { recursive: true });
    mkdirSync(repo);
    execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
    expect(existsSync(join(repo, '.git'))).toBe(true);
    writeFileSync(
      join(root, 'job', 'state.json'),
      JSON.stringify({ linkScanPath: join(home, '.claude', 'projects', '-r', `${sid}.jsonl`) }),
    );
    writeFileSync(join(root, 'capture-fetch.mjs'), CAPTURE_FETCH);
    const captureFile = join(root, 'capture.jsonl');
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      NEW_RELIC_AI_MCP_STORAGE_PATH: store,
      DOTENV_CONFIG_PATH: join(root, '.env'),
      NR_AI_MODE: 'cloud',
      NEW_RELIC_LICENSE_KEY: `${'a'.repeat(40)}NRAL`,
      NEW_RELIC_ACCOUNT_ID: '1234567',
      NEW_RELIC_AI_MCP_HARVEST_METRICS_MS: '300',
      NR_AI_DASHBOARD_PORT: String(await freePort()),
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_JOB_DIR: join(root, 'job'),
    };
    const hook = (event: string, n: number, command: string, extra: object) => {
      const r = spawnSync(process.execPath, [join(dist, 'hooks', 'collector-script.js')], {
        input: JSON.stringify({
          hook_event_name: event,
          session_id: sid,
          tool_name: 'Bash',
          tool_input: { command },
          tool_use_id: `toolu_${n}_${sid}`,
          cwd: repo,
          permission_mode: 'default',
          ...extra,
        }),
        env,
      });
      expect(r.status).toBe(0);
    };
    const ok = { tool_response: { stdout: '', stderr: '', interrupted: false } };
    const failed = { error: 'Exit code 1\npre-commit hook failed', is_interrupt: false };

    // Run in the repo, so the git log it reads is that repo's, which has no commits.
    const child = spawn(
      process.execPath,
      ['--import', join(root, 'capture-fetch.mjs'), join(dist, 'index.js'), '--stdio'],
      { cwd: repo, env: { ...env, CAPTURE_FILE: captureFile }, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const exited = new Promise((r) => child.once('exit', r));
    let buffered = '';
    const waiting = new Map<number, (text: string) => void>();
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
        const msg = JSON.parse(buffered.slice(0, nl)) as {
          id?: number;
          result?: { content?: Array<{ text?: string }> };
        };
        buffered = buffered.slice(nl + 1);
        if (msg.id !== undefined) waiting.get(msg.id)?.(msg.result?.content?.[0]?.text ?? '');
      }
    });
    let nextId = 1;
    const call = (method: string, params: unknown) =>
      new Promise<string>((res) => {
        const id = nextId++;
        waiting.set(id, res);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    type Report = {
      metrics: {
        commitCount: number;
        pushCount: number;
        velocityMetrics: { avgTimeBetweenCommitsMs: number | null };
      };
    };
    // Two days, not the default today: the push below starts 11.5 minutes
    // back, so in the first minutes after local midnight it counts toward
    // yesterday.
    const report = async (): Promise<Report> =>
      JSON.parse(
        await call('tools/call', {
          name: 'nr_observe_get_git_efficiency',
          arguments: { window: '2' },
        }),
      ) as Report;
    try {
      await call('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'git-amend-test', version: '1' },
      });
      await sleep(4000);
      // A commit that succeeded, then a second post for it that failed.
      hook('PreToolUse', 1, 'git commit -m one', {});
      hook('PostToolUse', 1, 'git commit -m one', ok);
      await sleep(1500);
      hook('PostToolUseFailure', 1, 'git commit -m one', failed);
      // A push whose pre outlived the Bash wait, so it counts as a timeout,
      // then its late post says it succeeded.
      appendToHookBuffer(
        join(store, `buffer-${sid}.jsonl`),
        JSON.stringify({
          mode: 'pre',
          tool: 'Bash',
          timestamp: Date.now() - 11.5 * 60_000,
          toolInput: { command: 'git push' },
          cwd: repo,
          permissionMode: 'default',
          sessionId: sid,
          toolUseId: `toolu_2_${sid}`,
        }) + '\n',
      );
      await sleep(2500);
      hook('PostToolUse', 2, 'git push', ok);
      hook('PreToolUse', 3, 'git commit -m two', {});
      hook('PostToolUse', 3, 'git commit -m two', ok);

      const deadline = Date.now() + 20_000;
      let seen = await report();
      while (seen.metrics.pushCount === 0 && Date.now() < deadline) {
        await sleep(250);
        seen = await report();
      }
      await sleep(1000);
      seen = await report();
      const gauges = lastGitGauges(captureFile);
      expect({
        commits: seen.metrics.commitCount,
        pushes: seen.metrics.pushCount,
        gap: seen.metrics.velocityMetrics.avgTimeBetweenCommitsMs,
        gauges: [gauges['ai.git.commit_count'], gauges['ai.git.push_count']],
      }).toEqual({ commits: 1, pushes: 1, gap: null, gauges: [1, 1] });
    } finally {
      child.kill('SIGTERM');
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
