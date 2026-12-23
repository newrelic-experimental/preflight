#!/usr/bin/env tsx
/**
 * Builds a Copilot CLI session-state fixture from a real session's `events.jsonl`.
 *
 * The file holds the whole chat, so this reads it in memory, keeps only the
 * `session.usage_record` fields the fixture schema names, and writes nothing
 * else. Read the output before committing it.
 *
 *   npm run capture:session-state -- --session <session id> --surface terminal \
 *     --cli-version 1.0.128 --scenario terminal-single-call --description "..." \
 *     [--copilot-home <dir>] [--call-id-prefix <prefix>] [--agent-host-session <id>]
 *     [--agent-session-data <dir>]
 *
 * `--agent-host-session` numbers the calls that VS Code agent-host session's `turn_usage` rows
 * name first, so the agent-host fixture and this one give those calls the same placeholder id.
 */
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

import { buildSessionStateFixture } from '../test/fixtures/copilot-session-state/build-session-state-fixture.js';

const OUT_DIR = resolve(import.meta.dirname, '../test/fixtures/copilot-session-state');
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** VS Code's per-session agent database directory on macOS. Pass `--agent-session-data` elsewhere. */
const DEFAULT_AGENT_SESSION_DATA = join(
  homedir(),
  'Library/Application Support/Code/agentSessionData',
);

/** The call id each `turn_usage` row of an agent-host session names, in row order, read from a copy. */
function agentHostCallIds(agentHostSession: string, agentSessionData: string): string[] {
  if (!SESSION_ID_PATTERN.test(agentHostSession))
    throw new Error('--agent-host-session must be a lowercase uuid');
  const source = join(agentSessionData, agentHostSession, 'session.db');
  const tmp = mkdtempSync(join(tmpdir(), 'session-state-capture-'));
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(source + suffix))
        copyFileSync(source + suffix, join(tmp, `session.db${suffix}`));
    }
    const db = new DatabaseSync(join(tmp, 'session.db'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT usage FROM turn_usage ORDER BY rowid').all() as {
        usage: string;
      }[];
      return rows.map(
        (r) =>
          (JSON.parse(r.usage) as { _meta: Record<string, { apiCallId: string }> })._meta[
            'vscode.modelCall'
          ]!.apiCallId,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      session: { type: 'string' },
      surface: { type: 'string' },
      'cli-version': { type: 'string' },
      scenario: { type: 'string' },
      description: { type: 'string' },
      'call-id-prefix': { type: 'string' },
      'agent-host-session': { type: 'string' },
      'agent-session-data': { type: 'string', default: DEFAULT_AGENT_SESSION_DATA },
      'copilot-home': { type: 'string', default: join(homedir(), '.copilot') },
      'captured-on': { type: 'string', default: new Date().toISOString().slice(0, 10) },
    },
  });
  const missing = ['session', 'surface', 'cli-version', 'scenario', 'description'].filter(
    (k) => !values[k as keyof typeof values],
  );
  if (missing.length > 0) throw new Error(`Missing required options: ${missing.join(', ')}`);
  const sessionId = values.session as string;
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error('--session must be a lowercase uuid');
  if (values.surface !== 'vscode-agent-host' && values.surface !== 'terminal') {
    throw new Error('--surface must be vscode-agent-host or terminal');
  }

  const source = join(values['copilot-home'] as string, 'session-state', sessionId, 'events.jsonl');
  const fixture = buildSessionStateFixture({
    surface: values.surface,
    copilotCliVersion: values['cli-version'] as string,
    capturedOn: values['captured-on'],
    scenario: values.scenario as string,
    description: values.description as string,
    homeDir: homedir(),
    sessionId,
    callIdPrefix: values['call-id-prefix'],
    callIdSeed: values['agent-host-session']
      ? agentHostCallIds(values['agent-host-session'], values['agent-session-data'])
      : undefined,
    lines: readFileSync(source, 'utf8').split('\n').filter(Boolean),
  });
  const path = join(OUT_DIR, `${fixture.meta.scenario}.json`);
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
  process.stderr.write(`Wrote ${path} (${fixture.lines.length} lines)\n`);
}

main();
