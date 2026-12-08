import { beforeAll, describe, it, expect } from '@jest/globals';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

interface DriftMetrics {
  readonly currentPromptHash: string | null;
  readonly currentVariantSessionCount: number;
  readonly variantStats: ReadonlyArray<{
    readonly promptHash: string;
    readonly sessionCount: number;
  }>;
}

interface RpcMessage {
  readonly id?: number;
  readonly result?: { readonly content?: ReadonlyArray<{ readonly text: string }> };
}

const dist = resolve(__dirname, '..', 'dist');
const PERSIST_MS = 300;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const server = createServer();
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => res(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

function makeSandbox(): {
  root: string;
  project: string;
  sid: string;
  env: Record<string, string>;
  bindToSession: () => Record<string, string>;
} {
  const root = mkdtempSync(join(tmpdir(), 'nr-instruction-drift-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  const sid = randomUUID();
  mkdirSync(join(home, '.claude', 'projects', '-drift'), { recursive: true });
  mkdirSync(join(root, 'store'), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'CLAUDE.md'), '# rules\nrun the tests\n');
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    NEW_RELIC_AI_MCP_STORAGE_PATH: join(root, 'store'),
    DOTENV_CONFIG_PATH: join(root, '.env'),
    NR_AI_MODE: 'local',
    NEW_RELIC_LICENSE_KEY: '',
    NEW_RELIC_ACCOUNT_ID: '',
    NR_AI_SESSION_PERSIST_INTERVAL_MS: String(PERSIST_MS),
    NR_AI_DASHBOARD_PORT: '0',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
  };
  const bindToSession = () => {
    mkdirSync(join(root, 'job'), { recursive: true });
    writeFileSync(
      join(root, 'job', 'state.json'),
      JSON.stringify({ linkScanPath: join(home, '.claude', 'projects', '-drift', `${sid}.jsonl`) }),
    );
    return { ...env, CLAUDE_JOB_DIR: join(root, 'job') };
  };
  return { root, project, sid, env, bindToSession };
}

function readInstructionFile(
  env: Record<string, string>,
  sid: string,
  project: string,
  file = 'CLAUDE.md',
): void {
  const toolUseId = `toolu_${randomUUID()}`;
  for (const event of ['PreToolUse', 'PostToolUse']) {
    const r = spawnSync(process.execPath, [join(dist, 'hooks', 'collector-script.js')], {
      input: JSON.stringify({
        hook_event_name: event,
        session_id: sid,
        tool_name: 'Read',
        tool_input: { file_path: join(project, file) },
        tool_use_id: toolUseId,
        cwd: project,
        permission_mode: 'default',
        ...(event === 'PostToolUse' && { tool_response: { success: true } }),
      }),
      env,
    });
    expect(r.status).toBe(0);
  }
}

function loadInstructionFile(env: Record<string, string>, sid: string, project: string): void {
  const r = spawnSync(process.execPath, [join(dist, 'hooks', 'collector-script.js')], {
    input: JSON.stringify({
      hook_event_name: 'InstructionsLoaded',
      session_id: sid,
      file_path: join(project, 'CLAUDE.md'),
      memory_type: 'Project',
      load_reason: 'session_start',
      cwd: project,
    }),
    env,
  });
  expect(r.status).toBe(0);
}

async function startLocalDashboard(env: Record<string, string>): Promise<{
  drift: () => Promise<DriftMetrics | null>;
  sessionsUnder: (expected: Record<string, number>) => Promise<Record<string, number>>;
  stop: () => Promise<void>;
}> {
  const port = await freePort();
  const child = spawn(process.execPath, [join(dist, 'index.js'), '--local'], {
    env: { ...env, NR_AI_DASHBOARD_PORT: String(port) },
    stdio: 'ignore',
  });
  const drift = async (): Promise<DriftMetrics | null> => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/instruction-drift`);
      return res.ok ? ((await res.json()) as DriftMetrics) : null;
    } catch {
      return null;
    }
  };
  await waitFor(drift, (m) => m !== null);
  return {
    drift,
    sessionsUnder: async (expected) =>
      countsByHash(await waitFor(drift, (m) => sameCounts(countsByHash(m), expected))),
    stop: () =>
      new Promise<void>((res) => {
        if (child.exitCode !== null) return res();
        child.once('exit', () => res());
        child.kill('SIGTERM');
      }),
  };
}

function startStdioEngine(env: Record<string, string>): {
  drift: () => Promise<DriftMetrics | null>;
  stop: () => Promise<void>;
} {
  const child = spawn(process.execPath, [join(dist, 'index.js'), '--stdio'], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let nextId = 1;
  let buffered = '';
  const waiting = new Map<number, (msg: RpcMessage) => void>();
  child.stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
      const msg = JSON.parse(buffered.slice(0, nl)) as RpcMessage;
      buffered = buffered.slice(nl + 1);
      if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
    }
  });
  const call = (method: string, params: unknown) =>
    new Promise<RpcMessage>((res) => {
      const id = nextId++;
      waiting.set(id, res);
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const ready = call('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'instruction-drift-test', version: '1' },
  });
  const drift = async (): Promise<DriftMetrics | null> => {
    await ready;
    const msg = await call('tools/call', {
      name: 'nr_observe_get_instruction_drift',
      arguments: {},
    });
    try {
      return JSON.parse(msg.result?.content?.[0]?.text ?? '') as DriftMetrics;
    } catch {
      return null;
    }
  };
  const stop = () =>
    new Promise<void>((res) => {
      child.once('exit', () => res());
      child.kill('SIGTERM');
    });
  return { drift, stop };
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await sleep(250);
    value = await read();
  }
  return value;
}

const counted = (m: DriftMetrics | null) => (m?.variantStats ?? []).map((v) => v.sessionCount);
const countsByHash = (m: DriftMetrics | null): Record<string, number> =>
  Object.fromEntries((m?.variantStats ?? []).map((v) => [v.promptHash, v.sessionCount]));
const sameCounts = (a: Record<string, number>, b: Record<string, number>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('instruction drift counts each session once', () => {
  beforeAll(() => {
    if (!existsSync(join(dist, 'index.js'))) {
      execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
    }
  }, 120_000);

  it('across checkpoints, a restart, and adoption of the saved session by a pending engine', async () => {
    const { root, project, sid, env, bindToSession } = makeSandbox();
    try {
      const bound = startStdioEngine(bindToSession());
      readInstructionFile(env, sid, project);
      await waitFor(bound.drift, (m) => counted(m).length > 0);
      await sleep(PERSIST_MS * 5);
      expect(counted(await bound.drift())).toEqual([1]);
      await bound.stop();

      const pending = startStdioEngine(env);
      await sleep(1000);
      readInstructionFile(env, sid, project);
      const adopted = await waitFor(pending.drift, (m) => m?.currentPromptHash != null);
      expect(adopted?.currentPromptHash).not.toBeNull();
      await sleep(PERSIST_MS * 5);
      const after = await pending.drift();
      expect(counted(after)).toEqual([1]);
      expect(after?.currentVariantSessionCount).toBe(1);
      await pending.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('a --local dashboard counts each observed session once, under the instructions it read', async () => {
    const { root, project, env } = makeSandbox();
    const other = join(root, 'other-project');
    mkdirSync(other, { recursive: true });
    const [v1, v2, otherRules] = [
      '# rules\nrun the tests\n',
      '# rules\nrun the tests twice\n',
      '# other rules\nship small PRs\n',
    ];
    writeFileSync(join(other, 'CLAUDE.md'), otherRules);
    writeFileSync(join(other, 'notes.md'), '# notes\n');
    const [first, second] = [randomUUID(), randomUUID()];
    const savedHash = (sid: string): unknown => {
      const dir = join(root, 'store', 'sessions');
      const file = readdirSync(dir).find((f) => f.endsWith(`_${sid}.json`));
      return file ? JSON.parse(readFileSync(join(dir, file), 'utf-8')).instructionPromptHash : null;
    };
    const expected = { [sha256(v1)]: 1, [sha256(otherRules)]: 1 };
    let local = await startLocalDashboard(env);
    try {
      readInstructionFile(env, first, project);
      expect(await local.sessionsUnder({ [sha256(v1)]: 1 })).toEqual({ [sha256(v1)]: 1 });
      writeFileSync(join(project, 'CLAUDE.md'), v2);
      readInstructionFile(env, first, project);
      expect(await local.sessionsUnder({ [sha256(v2)]: 1 })).toEqual({ [sha256(v2)]: 1 });
      writeFileSync(join(project, 'CLAUDE.md'), v1);
      readInstructionFile(env, first, project);
      loadInstructionFile(env, second, other);
      readInstructionFile(env, second, other, 'notes.md');
      expect(await local.sessionsUnder(expected)).toEqual(expected);
      await sleep(PERSIST_MS * 5);
      expect(savedHash(first)).toBe(sha256(v1));
      expect(savedHash(second)).toBe(sha256(otherRules));

      await local.stop();
      local = await startLocalDashboard(env);
      expect(await local.sessionsUnder(expected)).toEqual(expected);
    } finally {
      await local.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("a --local dashboard reads the platform's own instruction files", async () => {
    const { root, project, sid, env } = makeSandbox();
    writeFileSync(join(project, 'AGENTS.md'), '# codex rules\n');
    const local = await startLocalDashboard({ ...env, NEW_RELIC_AI_PLATFORM: 'codex' });
    try {
      readInstructionFile(env, sid, project, 'AGENTS.md');
      const expected = { [sha256('# codex rules\n')]: 1 };
      expect(await local.sessionsUnder(expected)).toEqual(expected);
    } finally {
      await local.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
