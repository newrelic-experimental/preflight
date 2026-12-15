/**
 * Manual drift check for the recorded platform corpus. Runs one real turn
 * through each installed tool that creates, edits and lists a file, records the
 * hook payloads it sends, and compares their shape (field paths and value
 * types, never values) with the committed `write-edit-list` fixture of the
 * same surface. It needs Kiro CLI and Copilot CLI installed and logged in, so
 * it is not part of CI.
 *
 *   npm run capture:platforms -- --check [--only <label>] [--corpus <dir>]
 *
 * Everything runs in a scratch directory. Raw recordings hold real paths and
 * are deleted afterwards; only the shape comparison is printed.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  diffShapes,
  payloadShape,
  type ShapeDrift,
} from '../test/fixtures/platforms/payload-shape.js';
import { parsePlatformFixture } from '../test/fixtures/platforms/platform-fixture-schema.js';
import { sanitizeCaptures, type RawCapture } from '../test/fixtures/platforms/sanitize-capture.js';

const SCENARIO = 'write-edit-list';
const PROMPT =
  "Create a file named greeting.txt containing 'hello world'. Then edit it, replacing 'world' with 'preflight'. Then list the files in this directory. One sentence report.";
const TURN_TIMEOUT_MS = 5 * 60_000;

/** The recorder from `test/fixtures/platforms/README.md`, with its output directory baked in. */
function recorderSource(captureDir: string): string {
  return `import { readFileSync, writeFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
const envNames = Object.keys(process.env).filter((k) => /^(KIRO|COPILOT|MCP_CLIENT|NEW_RELIC_AI)/i.test(k)).sort();
writeFileSync(${JSON.stringify(captureDir)} + '/' + Date.now() + '-' + process.pid + '.json', JSON.stringify({ argv: process.argv.slice(2), envNames, stdin }));
`;
}

interface Run {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

interface Surface {
  readonly label: string;
  /** The corpus directory holding this surface's fixture. */
  readonly platform: string;
  readonly binary: string;
  /** Writes the hooks file under `root`/`project` and returns how to run the turn. */
  readonly prepare: (root: string, project: string, hookCommand: string) => Run;
}

const KIRO_HOOKS = ['agentSpawn', 'userPromptSubmit', 'preToolUse', 'postToolUse', 'stop'];

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function prepareKiro(engineArgs: readonly string[]): Surface['prepare'] {
  return (_root, project, hookCommand) => {
    writeJson(join(project, '.kiro', 'agents', 'pf-drift.json'), {
      name: 'pf-drift',
      // Without a tool list the agent has no tools and the turn records only session events.
      tools: ['*'],
      hooks: Object.fromEntries(KIRO_HOOKS.map((h) => [h, [{ command: hookCommand }]])),
    });
    return {
      args: [
        'chat',
        '--no-interactive',
        '--trust-all-tools',
        ...engineArgs,
        '--agent',
        'pf-drift',
        PROMPT,
      ],
      env: {},
    };
  };
}

function prepareCopilot(
  location: 'user' | 'repo',
  events: readonly string[],
  entry: (hookCommand: string) => Record<string, string>,
): Surface['prepare'] {
  return (root, project, hookCommand) => {
    const copilotHome = join(root, 'copilot-home');
    const file =
      location === 'user'
        ? join(copilotHome, 'hooks', 'pf-drift.json')
        : join(project, '.github', 'hooks', 'pf-drift.json');
    mkdirSync(copilotHome, { recursive: true });
    writeJson(file, {
      version: 1,
      hooks: Object.fromEntries(events.map((e) => [e, [entry(hookCommand)]])),
    });
    return {
      args: ['-p', PROMPT, '--no-ask-user'],
      env: { COPILOT_HOME: copilotHome, COPILOT_ALLOW_ALL: 'true' },
    };
  };
}

export const SURFACES: readonly Surface[] = [
  { label: 'kiro-v3', platform: 'kiro-cli', binary: 'kiro-cli', prepare: prepareKiro([]) },
  {
    label: 'kiro-v2',
    platform: 'kiro-cli-v2',
    binary: 'kiro-cli',
    prepare: prepareKiro(['--agent-engine', 'v2']),
  },
  {
    label: 'copilot-user',
    platform: 'copilot-cli-pascal',
    binary: 'copilot',
    prepare: prepareCopilot(
      'user',
      ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'],
      (command) => ({ type: 'command', command }),
    ),
  },
  {
    label: 'copilot-repo',
    platform: 'copilot-cli',
    binary: 'copilot',
    prepare: prepareCopilot(
      'repo',
      ['sessionStart', 'userPromptSubmitted', 'preToolUse', 'postToolUse', 'sessionEnd'],
      (command) => ({ type: 'command', bash: command }),
    ),
  },
];

/** Recorder files are named `<epoch-ms>-<pid>.json`; sort numerically so same-millisecond events keep pid order. */
export function readCaptures(dir: string): RawCapture[] {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const [ms, pid] = f.slice(0, -'.json'.length).split('-').map(Number);
      return { f, ms: ms ?? 0, pid: pid ?? 0 };
    })
    .sort((a, b) => a.ms - b.ms || a.pid - b.pid);
  return files.map(({ f }) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as RawCapture);
}

function toolVersion(binary: string): string {
  const out = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  if (out.error || out.status !== 0) return 'unavailable';
  return (out.stdout.split('\n')[0] ?? '').trim();
}

export type SurfaceResult =
  | { readonly label: string; readonly status: 'skipped'; readonly reason: string }
  | { readonly label: string; readonly status: 'failed'; readonly reason: string }
  | {
      readonly label: string;
      readonly status: 'checked';
      readonly versions: string;
      readonly events: number;
      readonly drift: readonly ShapeDrift[];
    };

function checkSurface(surface: Surface, corpusDir: string): SurfaceResult {
  const { label } = surface;
  const before = toolVersion(surface.binary);
  if (before === 'unavailable') {
    return {
      label,
      status: 'skipped',
      reason: `${surface.binary} is not installed or did not answer --version`,
    };
  }
  const fixturePath = join(corpusDir, surface.platform, `${SCENARIO}.json`);
  const committed = parsePlatformFixture(JSON.parse(readFileSync(fixturePath, 'utf8')));

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-drift-')));
  try {
    const project = join(root, 'project');
    const captureDir = join(root, 'captures');
    mkdirSync(project);
    mkdirSync(captureDir);
    const recorder = join(root, 'recorder.mjs');
    writeFileSync(recorder, recorderSource(captureDir));
    const run = surface.prepare(root, project, `node ${recorder}`);

    const turn = spawnSync(surface.binary, [...run.args], {
      cwd: project,
      env: { ...process.env, ...run.env },
      stdio: 'ignore',
      timeout: TURN_TIMEOUT_MS,
    });
    const after = toolVersion(surface.binary);
    const captures = readCaptures(captureDir);
    if (captures.length === 0) {
      return {
        label,
        status: 'failed',
        reason: `no hook fired (exit ${String(turn.status)}${turn.error ? `, ${turn.error.message}` : ''}); is ${surface.binary} logged in?`,
      };
    }
    const sanitized = sanitizeCaptures(captures, {
      platform: surface.platform,
      homeDir: homedir(),
    });
    return {
      label,
      status: 'checked',
      versions: before === after ? before : `${before} -> ${after} (updated during the run)`,
      events: sanitized.events.length,
      drift: diffShapes(payloadShape(committed.events), payloadShape(sanitized.events)),
    };
  } catch (error) {
    return {
      label,
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Prints one block per surface and returns the process exit code: 1 on drift or failure, 2 when only skips, else 0. */
export function runDriftCheck(options: { only?: string; corpusDir: string }): number {
  const surfaces = SURFACES.filter((s) => options.only === undefined || s.label === options.only);
  if (surfaces.length === 0) {
    process.stderr.write(
      `No surface named ${options.only}. Known: ${SURFACES.map((s) => s.label).join(', ')}\n`,
    );
    return 1;
  }
  let failed = false;
  let skipped = false;
  for (const surface of surfaces) {
    const result = checkSurface(surface, options.corpusDir);
    if (result.status === 'skipped') {
      skipped = true;
      process.stdout.write(`SKIPPED ${result.label}: ${result.reason}\n`);
    } else if (result.status === 'failed') {
      failed = true;
      process.stdout.write(`FAILED  ${result.label}: ${result.reason}\n`);
    } else if (result.drift.length > 0) {
      failed = true;
      process.stdout.write(
        `DRIFT   ${result.label} [${result.versions}] ${result.events} events\n`,
      );
      for (const d of result.drift) process.stdout.write(`          ${d.group}: ${d.detail}\n`);
    } else {
      process.stdout.write(
        `OK      ${result.label} [${result.versions}] ${result.events} events, shape matches the corpus\n`,
      );
    }
  }
  if (failed) return 1;
  return skipped ? 2 : 0;
}
