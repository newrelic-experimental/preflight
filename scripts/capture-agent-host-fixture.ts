#!/usr/bin/env tsx
/**
 * Builds the agent-host fixture from a real VS Code session.
 *
 * Copies `agent-host.db`, the session's `session.db` and the Copilot CLI's
 * `session-store.db` (each with its `-wal` and `-shm` files) into a temporary
 * directory, opens only the copies read-only, and writes a scrubbed fixture
 * built from an allowlist of fields. The hook captures come from a recorder
 * like the one in `test/fixtures/platforms/README.md`.
 *
 *   tsx scripts/capture-agent-host-fixture.ts --session <agent-host session id> \
 *     --hooks <recorder dir> --vscode-version 1.146.0 --cli-version 1.0.128 \
 *     --scenario agent-two-turns --description "..." \
 *     [--vscode-user-data-dir <dir>] [--copilot-home <dir>]
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

import { buildAgentHostFixture } from '../test/fixtures/agent-host/build-agent-host-fixture.js';

import { readCaptures } from './platform-drift-check.js';

const OUT_DIR = resolve(import.meta.dirname, '../test/fixtures/agent-host');
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * VS Code's user data directory on macOS, the one holding `User/` and `agentSessionData/`.
 * Pass `--vscode-user-data-dir` elsewhere.
 */
const DEFAULT_VSCODE_USER_DATA_DIR = join(homedir(), 'Library/Application Support/Code');

type Row = Record<string, unknown>;

function openCopy(source: string, tmp: string, name: string): DatabaseSync {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(source + suffix)) copyFileSync(source + suffix, join(tmp, name + suffix));
  }
  return new DatabaseSync(join(tmp, name), { readOnly: true });
}

function ddl(db: DatabaseSync, table: string): string {
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(table) as {
    sql: string;
  };
  return row.sql;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      session: { type: 'string' },
      hooks: { type: 'string' },
      'vscode-version': { type: 'string' },
      'cli-version': { type: 'string' },
      scenario: { type: 'string' },
      description: { type: 'string' },
      'vscode-user-data-dir': { type: 'string', default: DEFAULT_VSCODE_USER_DATA_DIR },
      'copilot-home': { type: 'string', default: join(homedir(), '.copilot') },
      'captured-on': { type: 'string', default: new Date().toISOString().slice(0, 10) },
    },
  });
  const missing = [
    'session',
    'hooks',
    'vscode-version',
    'cli-version',
    'scenario',
    'description',
  ].filter((k) => !values[k as keyof typeof values]);
  if (missing.length > 0) throw new Error(`Missing required options: ${missing.join(', ')}`);
  const sessionId = values.session as string;
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error('--session must be a lowercase uuid');

  const code = values['vscode-user-data-dir'];
  const tmp = mkdtempSync(join(tmpdir(), 'agent-host-capture-'));
  try {
    const host = openCopy(join(code, 'User/globalStorage/agent-host.db'), tmp, 'agent-host.db');
    const sessionsV2Row = host
      .prepare(
        'SELECT session_uri, provider, start_time, payload_version, modified_time FROM sessions_v2 WHERE session_uri LIKE ?',
      )
      .get(`%${sessionId}%`) as Row | undefined;
    if (sessionsV2Row === undefined) throw new Error(`No sessions_v2 row for ${sessionId}`);
    const sessionsV2Ddl = ddl(host, 'sessions_v2');
    host.close();

    const db = openCopy(join(code, 'agentSessionData', sessionId, 'session.db'), tmp, 'session.db');
    const turns = db.prepare('SELECT id, event_id FROM turns ORDER BY rowid').all() as {
      id: string;
      event_id: string;
    }[];
    const turnUsage = db
      .prepare('SELECT rowid AS rowid, turn_id, usage FROM turn_usage ORDER BY rowid')
      .all() as { rowid: number; turn_id: string; usage: string }[];
    const turnsDdl = ddl(db, 'turns');
    const turnUsageDdl = ddl(db, 'turn_usage');
    db.close();

    const sdkSessionId = String(
      (
        JSON.parse(turnUsage[0]?.usage ?? '{}') as {
          _meta?: Record<string, { sdkSessionId?: string }>;
        }
      )._meta?.['vscode.modelCall']?.sdkSessionId,
    );
    if (!SESSION_ID_PATTERN.test(sdkSessionId)) throw new Error('turn_usage holds no sdkSessionId');
    const cli = openCopy(join(values['copilot-home'], 'session-store.db'), tmp, 'session-store.db');
    const cliEvents = cli
      .prepare(
        `SELECT turn_index, event_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, total_nano_aiu, request_multiplier, duration_ms, initiator, finish_reason, token_details_json
         FROM assistant_usage_events WHERE session_id = ? ORDER BY id`,
      )
      .all(sdkSessionId) as Row[];
    cli.close();

    const fixture = buildAgentHostFixture({
      vscodeVersion: values['vscode-version'] as string,
      copilotCliVersion: values['cli-version'] as string,
      capturedOn: values['captured-on'],
      scenario: values.scenario as string,
      description: values.description as string,
      homeDir: homedir(),
      agentHostSessionId: sessionId,
      sessionsV2Ddl,
      sessionsV2Row,
      turnsDdl,
      turnUsageDdl,
      turns,
      turnUsage,
      cliEvents,
      hookCaptures: readCaptures(values.hooks as string),
    });
    const path = join(OUT_DIR, `${fixture.meta.scenario}.json`);
    writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
    process.stderr.write(`Wrote ${path} (${fixture.sessionDb.turnUsage.length} turn_usage rows)\n`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main();
