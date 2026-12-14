/**
 * Manual end-to-end smoke test for the Kiro CLI and Copilot CLI hooks. Starts
 * an isolated local Preflight built from this checkout, runs one real turn in
 * each installed tool that creates, edits and lists a file with the built
 * collector as the hook command, and asserts what the server persisted for
 * that session. It needs both tools installed and logged in and `dist/` built,
 * so it is not part of CI.
 *
 *   npm run build:server
 *   npm run smoke:platforms [-- --only kiro|copilot] [--port 7795]
 *
 * The server runs under a throwaway HOME and storage dir with no New Relic key
 * (the same isolation as the verify-preflight skill). Only the hook commands
 * see that HOME: the tools run under the real one so their logins still work.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const PROMPT =
  "Create a file named greeting.txt containing 'hello world'. Then edit it, replacing 'world' with 'preflight'. Then list the files in this directory. One sentence report.";
const TURN_TIMEOUT_MS = 5 * 60_000;
const PERSIST_WAIT_MS = 30_000;
const REPO = resolve(import.meta.dirname, '..');

/** The fields of a persisted session summary this test reads. */
interface PersistedSession {
  readonly sessionId: string;
  readonly platform?: string;
  readonly toolCallCount: number;
  readonly toolBreakdown: Readonly<Record<string, number>>;
  readonly filesModified: readonly string[];
}

interface Surface {
  readonly label: string;
  readonly binary: string;
  /** The `platform` the collector stamps on the session. */
  readonly platform: string;
  /** Writes the tool's hooks file and returns the argv and env of the turn. */
  readonly prepare: (root: string, project: string, hookCommand: (sub: string) => string) => Run;
}

interface Run {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const SURFACES: readonly Surface[] = [
  {
    label: 'kiro',
    binary: 'kiro-cli',
    platform: 'kiro',
    prepare: (_root, project, hookCommand) => {
      writeJson(join(project, '.kiro', 'agents', 'pf-smoke.json'), {
        name: 'pf-smoke',
        tools: ['*'],
        hooks: {
          preToolUse: [{ command: hookCommand('pre-tool') }],
          postToolUse: [{ command: hookCommand('post-tool') }],
        },
      });
      return {
        args: ['chat', '--no-interactive', '--trust-all-tools', '--agent', 'pf-smoke', PROMPT],
        env: {},
      };
    },
  },
  {
    label: 'copilot',
    binary: 'copilot',
    platform: 'copilot',
    prepare: (root, _project, hookCommand) => {
      // The entries `preflight install --copilot` writes: a user-level file with PascalCase event names.
      const copilotHome = join(root, 'copilot-home');
      writeJson(join(copilotHome, 'hooks', 'pf-smoke.json'), {
        version: 1,
        hooks: {
          PreToolUse: [{ type: 'command', command: hookCommand('pre-tool') }],
          PostToolUse: [{ type: 'command', command: hookCommand('post-tool') }],
          PostToolUseFailure: [{ type: 'command', command: hookCommand('post-tool-failure') }],
        },
      });
      return {
        args: ['-p', PROMPT, '--no-ask-user'],
        env: { COPILOT_HOME: copilotHome, COPILOT_ALLOW_ALL: 'true' },
      };
    },
  },
];

function toolVersion(binary: string): string {
  const out = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  return out.error || out.status !== 0 ? 'unavailable' : (out.stdout.split('\n')[0] ?? '').trim();
}

/** The environment of the server and of every hook command: isolated HOME and storage, no New Relic key. */
function isolatedEnv(root: string, port: number): Record<string, string> {
  return {
    HOME: join(root, 'home'),
    NEW_RELIC_AI_MCP_STORAGE_PATH: join(root, 'store'),
    DOTENV_CONFIG_PATH: join(root, '.env'),
    NR_AI_DASHBOARD_PORT: String(port),
    NR_AI_MODE: 'local',
    NR_AI_SESSION_PERSIST_INTERVAL_MS: '1000',
    NEW_RELIC_LICENSE_KEY: '',
    NEW_RELIC_ACCOUNT_ID: '',
    NEW_RELIC_AI_LOG_LEVEL: 'info',
  };
}

async function startServer(root: string, port: number): Promise<ChildProcess> {
  const log = join(root, 'server.log');
  const child = spawn(
    process.execPath,
    [join(REPO, 'dist/index.js'), '--local', '--config', join(root, 'store', 'config.json')],
    {
      cwd: REPO,
      env: { ...cleanParentEnv(), ...isolatedEnv(root, port) },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  const chunks: Buffer[] = [];
  child.stderr?.on('data', (c: Buffer) => chunks.push(c));
  child.on('exit', () => writeFileSync(log, Buffer.concat(chunks)));
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`server exited during startup, see ${log}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return child;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error(`no /api/health on port ${port} after 30s`);
}

/** Inherited CLAUDE* variables would bind the server to the calling agent's own session. */
function cleanParentEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !e[0].startsWith('CLAUDE'),
    ),
  );
}

function readSessions(store: string): PersistedSession[] {
  const dir = join(store, 'sessions');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as PersistedSession);
}

async function waitForSession(
  store: string,
  platform: string,
  known: ReadonlySet<string>,
): Promise<PersistedSession | undefined> {
  const deadline = Date.now() + PERSIST_WAIT_MS;
  let last: PersistedSession | undefined;
  while (Date.now() < deadline) {
    last = readSessions(store).find((s) => s.platform === platform && !known.has(s.sessionId));
    if (last && last.toolCallCount >= 3) return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return last;
}

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

function assertSession(session: PersistedSession | undefined, platform: string): Check[] {
  if (!session) {
    return [
      { name: 'a session was persisted', ok: false, detail: `none with platform ${platform}` },
    ];
  }
  const tools = Object.keys(session.toolBreakdown);
  return [
    { name: 'a session was persisted', ok: true, detail: session.sessionId },
    {
      name: 'create, edit and list calls arrived',
      ok: session.toolCallCount >= 3,
      detail: `${session.toolCallCount} calls: ${tools.map((t) => `${t}x${session.toolBreakdown[t]}`).join(', ')}`,
    },
    {
      name: 'the written file is recorded as modified',
      ok: session.filesModified.some((f) => f.endsWith('greeting.txt')),
      detail: JSON.stringify(session.filesModified),
    },
  ];
}

async function smokeSurface(surface: Surface, root: string, store: string): Promise<Check[]> {
  const before = toolVersion(surface.binary);
  if (before === 'unavailable') {
    return [
      { name: `${surface.binary} installed`, ok: false, detail: 'not installed or no --version' },
    ];
  }
  const project = join(root, `project-${surface.label}`);
  mkdirSync(project);
  const hookEnv = Object.entries({
    ...isolatedEnv(root, 0),
    NEW_RELIC_AI_PLATFORM: surface.platform,
  })
    .filter(([k]) => k !== 'NR_AI_DASHBOARD_PORT')
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  const collector = join(REPO, 'dist/hooks/collector-script.js');
  const run = surface.prepare(root, project, (sub) => `${hookEnv} node ${collector} ${sub}`);
  const known = new Set(readSessions(store).map((s) => s.sessionId));

  const turn = spawnSync(surface.binary, [...run.args], {
    cwd: project,
    env: { ...process.env, ...run.env },
    stdio: 'ignore',
    timeout: TURN_TIMEOUT_MS,
  });
  const after = toolVersion(surface.binary);
  const session = await waitForSession(store, surface.platform, known);
  const checks = assertSession(session, surface.platform);
  return [
    {
      name: 'the turn ran',
      ok: turn.status === 0,
      detail: `exit ${String(turn.status)}, ${before === after ? before : `${before} -> ${after}`}`,
    },
    ...checks,
  ];
}

async function stopServer(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null) return;
  const exited = new Promise<void>((r) => server.once('exit', () => r()));
  server.kill();
  await exited;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { only: { type: 'string' }, port: { type: 'string', default: '7795' } },
  });
  const port = Number(values.port);
  const surfaces = SURFACES.filter((s) => values.only === undefined || s.label === values.only);
  if (surfaces.length === 0) throw new Error(`Unknown --only ${values.only}`);
  for (const file of ['dist/index.js', 'dist/hooks/collector-script.js']) {
    if (!existsSync(join(REPO, file)))
      throw new Error(`${file} is missing; run npm run build:server`);
  }

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-smoke-')));
  mkdirSync(join(root, 'home'));
  mkdirSync(join(root, 'store'), { mode: 0o700 });
  const server = await startServer(root, port);
  let failed = false;
  try {
    for (const surface of surfaces) {
      process.stdout.write(`${surface.label}\n`);
      for (const check of await smokeSurface(surface, root, join(root, 'store'))) {
        failed ||= !check.ok;
        process.stdout.write(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}\n`);
      }
    }
    await stopServer(server);
    const log = existsSync(join(root, 'server.log'))
      ? readFileSync(join(root, 'server.log'), 'utf8')
      : '';
    const sends = (log.match(/harvest|ingest/gi) ?? []).length;
    failed ||= sends > 0;
    process.stdout.write(
      `${sends === 0 ? 'ok  ' : 'FAIL'} the run sent nothing to New Relic (${sends} harvest/ingest log lines)\n`,
    );
  } finally {
    await stopServer(server);
    rmSync(root, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
