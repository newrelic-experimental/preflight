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
import { join } from 'node:path';

import {
  diffShapes,
  payloadShape,
  type ShapeDrift,
} from '../test/fixtures/platforms/payload-shape.js';
import { parsePlatformFixture } from '../test/fixtures/platforms/platform-fixture-schema.js';
import { sanitizeCaptures, type RawCapture } from '../test/fixtures/platforms/sanitize-capture.js';

import {
  prepareCopilot,
  prepareKiro,
  toolVersion,
  TURN_TIMEOUT_MS,
  type HookCommands,
  type Run,
} from './platform-cli-turn.js';

const SCENARIO = 'write-edit-list';

/** The recorder from `test/fixtures/platforms/README.md`, with its output directory baked in. */
function recorderSource(captureDir: string): string {
  return `import { readFileSync, writeFileSync } from 'node:fs';
const stdin = readFileSync(0, 'utf8');
const envNames = Object.keys(process.env).filter((k) => /^(KIRO|COPILOT|DEVIN|WINDSURF|MCP_CLIENT|NEW_RELIC_AI)/i.test(k)).sort();
writeFileSync(${JSON.stringify(captureDir)} + '/' + Date.now() + '-' + process.pid + '.json', JSON.stringify({ argv: process.argv.slice(2), envNames, stdin }));
`;
}

interface Surface {
  readonly label: string;
  /** The corpus directory holding this surface's fixture. */
  readonly platform: string;
  readonly binary: string;
  /** Writes the hooks file under `root`/`project` and returns how to run the turn. */
  readonly prepare: (root: string, project: string, hookCommand: string) => Run;
}

/** The same command on every listed event. */
function onEvery(events: readonly string[], command: string): HookCommands {
  return Object.fromEntries(events.map((e) => [e, command]));
}

const KIRO_EVENTS = ['agentSpawn', 'userPromptSubmit', 'preToolUse', 'postToolUse', 'stop'];

function kiroSurface(label: string, platform: string, engineArgs: readonly string[]): Surface {
  return {
    label,
    platform,
    binary: 'kiro-cli',
    prepare: (_root, project, command) =>
      prepareKiro(project, 'pf-drift', onEvery(KIRO_EVENTS, command), engineArgs),
  };
}

export const SURFACES: readonly Surface[] = [
  kiroSurface('kiro-v3', 'kiro-cli', []),
  kiroSurface('kiro-v2', 'kiro-cli-v2', ['--agent-engine', 'v2']),
  {
    label: 'copilot-user',
    platform: 'copilot-cli-pascal',
    binary: 'copilot',
    prepare: (root, project, command) =>
      prepareCopilot(
        root,
        project,
        'pf-drift',
        'user',
        onEvery(
          ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'],
          command,
        ),
      ),
  },
  {
    label: 'copilot-repo',
    platform: 'copilot-cli',
    binary: 'copilot',
    prepare: (root, project, command) =>
      prepareCopilot(
        root,
        project,
        'pf-drift',
        'repo',
        onEvery(
          ['sessionStart', 'userPromptSubmitted', 'preToolUse', 'postToolUse', 'sessionEnd'],
          command,
        ),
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
